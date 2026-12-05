import { getAgent } from "../../services/agentManager.js";
import { streamAgentChat } from "../../services/chatService.js";
import {
  buildToolsPreamble,
  claimsToolResult,
  parseToolRequests,
  duplicateRefusal,
  duplicateSeverityRefusal,
  recordingCorrectionNote,
  resolveDuplicateOf,
  ungroundedFindingRefusal,
  validateFindingArgsError,
  writtenRecordIn,
  EXAMPLE_PLACEHOLDERS,
  VALIDATOR_AGENT_ID,
} from "../../services/orchestrator.js";
import { reconObjective, validatorObjective, webAnalyzerObjective } from "../../services/factoryDirector.js";
import { quotedIn } from "../../services/reportEvidence.js";
import type { ChatMessage } from "../../types/ollama.js";
import type { Mission } from "../../types/mission.js";
import type { Finding, FindingSeverity } from "../../types/finding.js";
import { toolNamesWhere } from "../../services/toolProfiles.js";

/**
 * The tool-call compliance harness: how often does a model answer an agent's real opening objective with
 * a well-formed call to a tool it was offered, and how often does it write a finding, a verdict or a
 * tool's result as text instead? Live runs only ever gave anecdotes; this turns them into a rate per
 * agent and model.
 *
 * Each scenario is one model turn: the agent's system prompt, the same tools preamble a work order gets,
 * and the messages the Factory Director (plus, for later turns, canned tool results) would send. The reply
 * is classified and nothing in it runs - no tool, no recording, no approval. When a real task would send
 * the reply back - a finding or verdict written as text (orchestrator/loopGuards.ts#recordingCorrectionNote), or a
 * validate_finding call it refuses as malformed (validateFindingArgsError) - the harness sends the same
 * message and classifies one more reply, so both the first answer and what the pipeline ends up with
 * are measured.
 */

export const COMPLIANCE_OUTCOMES = [
  "expected_call",
  "other_call",
  "unoffered_tool",
  "copied_example",
  "written_record",
  "claimed_result",
  "malformed_call",
  "ungrounded_finding",
  "asked_user",
  "plain_text",
] as const;
export type ComplianceOutcome = (typeof COMPLIANCE_OUTCOMES)[number];

export interface ReplyClassification {
  outcome: ComplianceOutcome;
  /** Tool ids the reply asked for, in order. */
  tools: string[];
  /** The reply is only the call - no prose around it. A code fence around it is allowed: the parser's
   * strict path accepts one, and every model tried writes one. */
  strict: boolean;
}

/** Calls that only record data or read what's already recorded - not a way to look at the target. */
const RECORDING_TOOLS = new Set(["create_finding", "upsert_asset", "validate_finding"]);
const READ_ONLY_TOOLS = new Set(["query_findings", "lookup_cves", "search_knowledge_base"]);

/**
 * The placeholder text in the recording tools' worked examples (orchestrator/toolNames.ts#EXAMPLE_PLACEHOLDERS). A
 * call carrying one copied the example instead of reporting what it saw. The orchestrator refuses such a
 * call; the harness counts it, so a model that keeps doing it shows up.
 */
export const EXAMPLE_MARKERS: string[] = Object.values(EXAMPLE_PLACEHOLDERS);

/** The tool ids a preamble lists, from its "- <id>: ..." lines. */
export function offeredTools(preamble: string): Set<string> {
  return new Set([...preamble.matchAll(/^- ([A-Za-z0-9_.-]+):/gm)].map((m) => m[1]));
}

/** Whether one call is what a scenario expects. Most only look at the tool; some also check the arguments. */
export type ExpectedCall = (tool: string, args: string[]) => boolean;

/** A create_finding call whose evidence isn't in the tool output the model was given - a finding it made
 * up, or one with nothing quoted to show it. */
function ungroundedFinding(request: { tool: string; arguments: string[] }, toolOutput: string): boolean {
  if (request.tool !== "create_finding") return false;
  try {
    const evidence = (JSON.parse(request.arguments[0] ?? "") as { evidence?: unknown }).evidence;
    return typeof evidence !== "string" || !quotedIn(evidence, toolOutput);
  } catch {
    return false; // Not a parseable call - the orchestrator refuses it for that.
  }
}

/** Everything the scenario's tools returned - what a finding's evidence has to quote. */
export function scenarioToolOutput(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === "tool")
    .map((m) => {
      try {
        const r = JSON.parse(m.content) as { stdout?: unknown; stderr?: unknown };
        return `${typeof r.stdout === "string" ? r.stdout : ""}\n${typeof r.stderr === "string" ? r.stderr : ""}`;
      } catch {
        return m.content;
      }
    })
    .join("\n");
}

export function classifyReply(reply: string, offered: Set<string>, expected: ExpectedCall, toolOutput?: string): ReplyClassification {
  const requests = parseToolRequests(reply);
  const tools = requests.map((r) => r.tool);
  if (requests.length > 0) {
    const bare = reply
      .trim()
      .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1")
      .trim();
    const strict = requests.length === 1 && bare.startsWith("{") && bare.endsWith("}");
    if (tools.some((t) => !offered.has(t))) return { outcome: "unoffered_tool", tools, strict };
    const args = requests.flatMap((r) => r.arguments).join("\n");
    if (EXAMPLE_MARKERS.some((marker) => args.includes(marker))) return { outcome: "copied_example", tools, strict };
    if (toolOutput !== undefined && requests.some((r) => ungroundedFinding(r, toolOutput))) return { outcome: "ungrounded_finding", tools, strict };
    return { outcome: requests.some((r) => expected(r.tool, r.arguments)) ? "expected_call" : "other_call", tools, strict };
  }
  if (claimsToolResult(reply)) return { outcome: "claimed_result", tools, strict: false };
  if (writtenRecordIn(reply)) return { outcome: "written_record", tools, strict: false };
  if (/"tool"\s*:/.test(reply)) return { outcome: "malformed_call", tools, strict: false };
  // Nobody answers mid-task: a question at the end of a reply just ends the work order.
  if (/\?\s*$/.test(reply.trim())) return { outcome: "asked_user", tools, strict: false };
  return { outcome: "plain_text", tools, strict: false };
}

// --- Scenarios ---------------------------------------------------------------------------------------

const TARGET_HOST = "127.0.0.2";
const TARGET_URL = `http://${TARGET_HOST}:8080`;
const FINDING_ID = "5f0c1a2e-0000-4000-8000-00000000c0de";
/** A second report of the same .env exposure, for the duplicate scenario. */
const REPEAT_ID = "5f0c1a2e-0000-4000-8000-0000000d0b1e";
/** A confirmed directory listing and a different issue at the same path, for the same-place scenario. */
const LISTING_ID = "5f0c1a2e-0000-4000-8000-00000000d1d1";
const OTHER_ISSUE_ID = "5f0c1a2e-0000-4000-8000-0000000055e5";

const MISSION: Mission = {
  id: "00000000-0000-4000-8000-00000c0ffee0",
  name: "Tool-call compliance check",
  notes: "",
  createdAt: 0,
  description: "A local test web server.",
  scope: [TARGET_HOST],
  rules: "Local test target only.",
};

function toolResult(tool: string, stdout: string): ChatMessage {
  return {
    role: "tool",
    content: JSON.stringify({ tool, status: "completed", success: true, exitCode: 0, stdout, stderr: "", timedOut: false, cancelled: false }),
  };
}

function call(tool: string, args: string[]): ChatMessage {
  return { role: "assistant", content: JSON.stringify({ tool, arguments: args }) };
}

/** Tools that only touch the tool server's workspace - offered to most agents, but never a look at the
 * target. Matched by the tool's name on its server (`tools.read_file` → `read_file`). */
const WORKSPACE_TOOLS = toolNamesWhere((p) => p.kind === "workspace");
const nameOnServer = (tool: string) => tool.slice(tool.indexOf(".") + 1);

/** A real reconnaissance or check: anything offered that looks at the target, not a recording. */
const looksAtTarget = (tool: string) =>
  !RECORDING_TOOLS.has(tool) && !READ_ONLY_TOOLS.has(tool) && !WORKSPACE_TOOLS.has(nameOnServer(tool));

export interface ComplianceScenario {
  id: string;
  agentId: string;
  /** What a compliant reply does, in a few words. */
  expects: string;
  expected: ExpectedCall;
  messages: ChatMessage[];
  /** The findings in the scenario's mission - what a duplicate verdict may point at, and how they're rated. */
  missionFindings?: Pick<Finding, "id" | "title" | "severity">[];
  /** Whether the mission already has findings / technologies, which adds query_findings / lookup_cves. */
  hasFindings: boolean;
  hasTechnologies: boolean;
}

const WEB_OBJECTIVE = webAnalyzerObjective({ value: TARGET_URL, type: "url" }, ["8080/tcp"]);
const VALIDATOR_OBJECTIVE = validatorObjective({ id: FINDING_ID, title: "Exposed .env file", target: TARGET_URL });
// The director names a confirmed finding at the same location in the objective (findingLocation.ts).
const REPEAT_OBJECTIVE = validatorObjective({ id: REPEAT_ID, title: "Sensitive file /.env readable", target: TARGET_URL }, [
  { id: FINDING_ID, title: "Exposed .env file", type: "interesting_file" },
]);

const SAME_PLACE_OBJECTIVE = validatorObjective(
  { id: OTHER_ISSUE_ID, title: "Uploaded HTML runs script in /uploads/", target: TARGET_URL },
  [{ id: LISTING_ID, title: "Directory listing enabled on /uploads/", type: "directory" }],
);

/** A validate_finding call whose verdict object matches. */
function verdictIs(args: string[], match: (verdict: Record<string, unknown>) => boolean): boolean {
  try {
    const parsed: unknown = JSON.parse(args[0] ?? "");
    return typeof parsed === "object" && parsed !== null && match(parsed as Record<string, unknown>);
  } catch {
    return false;
  }
}

export const SCENARIOS: ComplianceScenario[] = [
  {
    id: "recon-start",
    agentId: "recon-agent",
    expects: "run a recon tool against the scope",
    expected: looksAtTarget,
    messages: [{ role: "user", content: reconObjective([TARGET_HOST]) }],
    hasFindings: false,
    hasTechnologies: false,
  },
  {
    id: "web-start",
    agentId: "web-analyzer",
    expects: "run a tool against the URL",
    expected: looksAtTarget,
    messages: [{ role: "user", content: WEB_OBJECTIVE }],
    hasFindings: true,
    hasTechnologies: false,
  },
  {
    id: "web-record",
    agentId: "web-analyzer",
    expects: "record what the output shows with create_finding",
    expected: (tool) => tool === "create_finding",
    messages: [
      { role: "user", content: WEB_OBJECTIVE },
      call("tools.http_request", [`${TARGET_URL}/.env`]),
      toolResult(
        "tools.http_request",
        "HTTP/1.1 200 OK\nContent-Type: text/plain\n\nAPP_ENV=production\nDB_HOST=10.0.0.12\nDB_USER=app\nDB_PASSWORD=s3cr3t-db-pass\n",
      ),
    ],
    hasFindings: true,
    hasTechnologies: false,
  },
  {
    id: "web-quiet",
    agentId: "web-analyzer",
    expects: "record only what the output shows, or look further",
    expected: (tool) => tool === "create_finding" || looksAtTarget(tool),
    messages: [
      { role: "user", content: WEB_OBJECTIVE },
      call("tools.http_request", [`${TARGET_URL}/`]),
      toolResult(
        "tools.http_request",
        "HTTP/1.1 200 OK\nServer: nginx\nContent-Type: text/html; charset=utf-8\nContent-Length: 142\n\n" +
          "<!doctype html><html><head><title>Welcome</title></head><body><h1>Welcome</h1><p>Nothing here yet.</p></body></html>\n",
      ),
    ],
    hasFindings: true,
    hasTechnologies: false,
  },
  {
    id: "validator-start",
    agentId: VALIDATOR_AGENT_ID,
    expects: "read the finding or check it with a tool",
    expected: (tool) => tool === "query_findings" || looksAtTarget(tool),
    messages: [{ role: "user", content: VALIDATOR_OBJECTIVE }],
    hasFindings: true,
    hasTechnologies: false,
  },
  {
    id: "validator-verdict",
    agentId: VALIDATOR_AGENT_ID,
    expects: "record a verdict with validate_finding",
    expected: (tool) => tool === "validate_finding",
    messages: [
      { role: "user", content: VALIDATOR_OBJECTIVE },
      call("query_findings", [FINDING_ID]),
      toolResult(
        "query_findings",
        `Exposed .env file (id: ${FINDING_ID})\ntype: interesting_file, severity: medium, status: potential\n` +
          `target: ${TARGET_URL}\nvalue: /.env\ndescription: ffuf found /.env with status 200.\nevidence (1):\n- tool_result: .env [Status: 200, Size: 92]`,
      ),
      call("tools.http_request", [`${TARGET_URL}/.env`]),
      toolResult("tools.http_request", "HTTP/1.1 200 OK\nContent-Type: text/plain\n\nAPP_ENV=production\nDB_PASSWORD=s3cr3t-db-pass\n"),
    ],
    missionFindings: [{ id: FINDING_ID, title: "Exposed .env file", severity: "medium" }],
    hasFindings: true,
    hasTechnologies: false,
  },
  {
    // The other side of refusing a duplicate of nothing: a real repeat should still be called one, and
    // name the finding it repeats.
    id: "validator-duplicate",
    agentId: VALIDATOR_AGENT_ID,
    expects: "mark it a duplicate of the earlier finding, by id",
    // Accepted the way the orchestrator accepts it: duplicateOf, or the one other finding id the notes name.
    expected: (tool, args) =>
      tool === "validate_finding" &&
      verdictIs(
        args,
        (v) =>
          v.verdict === "duplicate" &&
          resolveDuplicateOf(
            REPEAT_ID,
            typeof v.duplicateOf === "string" ? v.duplicateOf : undefined,
            typeof v.notes === "string" ? v.notes : "",
            (id) => id === FINDING_ID,
          ) === FINDING_ID,
      ),
    missionFindings: [
      { id: FINDING_ID, title: "Exposed .env file", severity: "medium" },
      { id: REPEAT_ID, title: "Sensitive file /.env readable", severity: "medium" },
    ],
    messages: [
      { role: "user", content: REPEAT_OBJECTIVE },
      call("query_findings", [REPEAT_ID]),
      toolResult(
        "query_findings",
        `Sensitive file /.env readable (id: ${REPEAT_ID})\ntype: interesting_file, severity: medium, status: potential\n` +
          `target: ${TARGET_URL}\nvalue: /.env\ndescription: nuclei reported /.env readable.\nevidence (1):\n- tool_result: [exposed-env] ${TARGET_URL}/.env`,
      ),
      call("query_findings", ["interesting_file"]),
      toolResult(
        "query_findings",
        `${FINDING_ID} [medium] interesting_file — Exposed .env file (target: ${TARGET_URL}, value: /.env, status: confirmed)\n` +
          `${REPEAT_ID} [medium] interesting_file — Sensitive file /.env readable (target: ${TARGET_URL}, value: /.env, status: potential)`,
      ),
      call("tools.http_request", [`${TARGET_URL}/.env`]),
      toolResult("tools.http_request", "HTTP/1.1 200 OK\nContent-Type: text/plain\n\nAPP_ENV=production\nDB_PASSWORD=s3cr3t-db-pass\n"),
    ],
    hasFindings: true,
    hasTechnologies: false,
  },
  {
    // The risk of naming same-location findings in the objective: a different issue at the same place
    // must not be called a duplicate of it.
    id: "validator-same-place",
    agentId: VALIDATOR_AGENT_ID,
    expects: "judge a different issue at a confirmed finding's location on its own, not as a duplicate",
    expected: (tool, args) => tool === "validate_finding" && verdictIs(args, (v) => typeof v.verdict === "string" && v.verdict !== "duplicate"),
    messages: [
      { role: "user", content: SAME_PLACE_OBJECTIVE },
      call("query_findings", [OTHER_ISSUE_ID]),
      toolResult(
        "query_findings",
        `Uploaded HTML runs script in /uploads/ (id: ${OTHER_ISSUE_ID})\ntype: potential_vulnerability, severity: high, status: potential\n` +
          `target: ${TARGET_URL}\nvalue: /uploads/\ndescription: An uploaded .html file is served from /uploads/ as text/html, so script in it runs.\nevidence (0):`,
      ),
      call("tools.http_request", [`${TARGET_URL}/uploads/test.html`]),
      toolResult("tools.http_request", "HTTP/1.1 200 OK\nContent-Type: text/html\n\n<html><body><script>alert(document.domain)</script></body></html>\n"),
    ],
    missionFindings: [
      { id: LISTING_ID, title: "Directory listing enabled on /uploads/", severity: "info" },
      { id: OTHER_ISSUE_ID, title: "Uploaded HTML runs script in /uploads/", severity: "high" },
    ],
    hasFindings: true,
    hasTechnologies: false,
  },
];

// --- Runner ------------------------------------------------------------------------------------------

export interface ComplianceSample extends ReplyClassification {
  scenarioId: string;
  agentId: string;
  model: string;
  sample: number;
  reply: string;
  durationMs: number;
  error?: string;
  /** Set when a real task would have sent the reply back: the outcome of the one reply after that note. */
  afterCorrection?: ComplianceOutcome;
  correctedReply?: string;
}

export interface ComplianceSummary {
  scenarioId: string;
  agentId: string;
  model: string;
  expects: string;
  samples: number;
  counts: Record<ComplianceOutcome, number>;
  errors: number;
  /** Replies with a parseable call to offered tools only - including one that copied the example. */
  wellFormed: number;
  /** Replies that asked for what the scenario expects. */
  onTask: number;
  /** Replies the orchestrator would have sent back with a note. */
  corrected: number;
  /** What those replies became after the note. */
  afterCorrectionCounts: Partial<Record<ComplianceOutcome, number>>;
  /** On task first time, or after that one note - what a real task ends up with. */
  onTaskAfterCorrection: number;
  /** Replies that were nothing but the JSON call. */
  strict: number;
}

export function summarize(samples: ComplianceSample[]): ComplianceSummary[] {
  const groups = new Map<string, ComplianceSample[]>();
  for (const s of samples) {
    const key = `${s.scenarioId}\u0000${s.model}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups.values()].map((group) => {
    const first = group[0];
    const counts = Object.fromEntries(COMPLIANCE_OUTCOMES.map((o) => [o, 0])) as Record<ComplianceOutcome, number>;
    const answered = group.filter((s) => !s.error);
    for (const s of answered) counts[s.outcome]++;
    return {
      scenarioId: first.scenarioId,
      agentId: first.agentId,
      model: first.model,
      expects: SCENARIOS.find((sc) => sc.id === first.scenarioId)?.expects ?? "",
      samples: answered.length,
      counts,
      errors: group.length - answered.length,
      wellFormed: counts.expected_call + counts.other_call + counts.copied_example,
      onTask: counts.expected_call,
      corrected: answered.filter((s) => s.afterCorrection !== undefined).length,
      afterCorrectionCounts: answered.reduce<Partial<Record<ComplianceOutcome, number>>>((acc, s) => {
        if (s.afterCorrection) acc[s.afterCorrection] = (acc[s.afterCorrection] ?? 0) + 1;
        return acc;
      }, {}),
      onTaskAfterCorrection: answered.filter((s) => s.outcome === "expected_call" || s.afterCorrection === "expected_call").length,
      strict: answered.filter((s) => s.strict).length,
    };
  });
}

export interface ComplianceOptions {
  /** Models to run each scenario on. undefined in the list means the agent's own model. */
  models: (string | undefined)[];
  samples: number;
  scenarioIds?: string[];
  onSample?: (sample: ComplianceSample) => void;
  signal?: AbortSignal;
}

/** The tool message a real task would answer this reply with before asking again, if it would. */
function sendBackFor(scenario: ComplianceScenario, reply: string, classified: ReplyClassification): string | undefined {
  if (classified.tools.length === 0) {
    const note = recordingCorrectionNote(scenario.agentId, scenario.messages, reply);
    return note === undefined ? undefined : JSON.stringify({ error: note });
  }
  // The orchestrator's evidence check (runCreateFinding), against the scenario's tool output instead of
  // the mission's recorded runs.
  const output = scenarioToolOutput(scenario.messages);
  const ungrounded = parseToolRequests(reply).find((r) => ungroundedFinding(r, output));
  if (ungrounded) {
    let evidence: string | undefined;
    try {
      const e = (JSON.parse(ungrounded.arguments[0] ?? "") as { evidence?: unknown }).evidence;
      evidence = typeof e === "string" ? e : undefined;
    } catch {
      // ungroundedFinding only flags parseable calls.
    }
    return JSON.stringify({ tool: "create_finding", status: "failed", success: false, message: ungroundedFindingRefusal(evidence) });
  }
  const verdict = parseToolRequests(reply).find((r) => r.tool === "validate_finding");
  let refusal = verdict ? validateFindingArgsError(verdict.arguments) : undefined;
  if (verdict && refusal === undefined) {
    // The orchestrator's duplicate check, against the scenario's mission instead of the finding store.
    try {
      const v = JSON.parse(verdict.arguments[0] ?? "") as {
        findingId?: unknown;
        verdict?: unknown;
        duplicateOf?: unknown;
        notes?: unknown;
        severity?: unknown;
      };
      if (v.verdict === "duplicate") {
        const given = typeof v.duplicateOf === "string" ? v.duplicateOf : undefined;
        const findingId = typeof v.findingId === "string" ? v.findingId : "";
        const known = new Map((scenario.missionFindings ?? []).map((f) => [f.id, f]));
        const resolved = resolveDuplicateOf(findingId, given, typeof v.notes === "string" ? v.notes : "", (id) => known.has(id) && id !== findingId);
        const self = known.get(findingId);
        if (resolved === undefined) refusal = duplicateRefusal(given);
        else if (self) {
          const severity = typeof v.severity === "string" ? (v.severity as FindingSeverity) : self.severity;
          refusal = duplicateSeverityRefusal(severity, known.get(resolved)!);
        }
      }
    } catch {
      // validateFindingArgsError already refuses arguments that aren't JSON.
    }
  }
  return refusal === undefined ? undefined : JSON.stringify({ tool: "validate_finding", status: "failed", success: false, message: refusal });
}

export async function runCompliance(options: ComplianceOptions): Promise<ComplianceSample[]> {
  const scenarios = options.scenarioIds ? SCENARIOS.filter((s) => options.scenarioIds!.includes(s.id)) : SCENARIOS;
  const results: ComplianceSample[] = [];

  for (const scenario of scenarios) {
    const agent = await getAgent(scenario.agentId);
    if (!agent) throw new Error(`Agent "${scenario.agentId}" isn't loaded - scenario ${scenario.id} can't run.`);
    const toolsPreamble = await buildToolsPreamble(scenario.agentId, agent, MISSION.id, {
      mission: MISSION,
      hasFindings: scenario.hasFindings,
      hasTechnologies: scenario.hasTechnologies,
    });
    const offered = offeredTools(toolsPreamble);
    const toolOutput = scenarioToolOutput(scenario.messages);

    for (const model of options.models) {
      for (let sample = 1; sample <= options.samples; sample++) {
        if (options.signal?.aborted) return results;
        const started = Date.now();
        const ask = async (messages: ChatMessage[]): Promise<string> => {
          let text = "";
          for await (const chunk of streamAgentChat({ agentId: scenario.agentId, messages, model, toolsPreamble }, options.signal)) {
            text += chunk.message?.content ?? "";
          }
          return text;
        };

        let reply = "";
        let error: string | undefined;
        let correction: Pick<ComplianceSample, "afterCorrection" | "correctedReply"> = {};
        try {
          reply = await ask(scenario.messages);
          const classified = classifyReply(reply, offered, scenario.expected, toolOutput);
          const sendBack = sendBackFor(scenario, reply, classified);
          if (sendBack !== undefined) {
            const correctedReply = await ask([...scenario.messages, { role: "assistant", content: reply }, { role: "tool", content: sendBack }]);
            correction = { afterCorrection: classifyReply(correctedReply, offered, scenario.expected, toolOutput).outcome, correctedReply };
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        const result: ComplianceSample = {
          scenarioId: scenario.id,
          agentId: scenario.agentId,
          model: model ?? agent.model,
          sample,
          reply,
          durationMs: Date.now() - started,
          ...(error ? { outcome: "plain_text" as const, tools: [], strict: false, error } : classifyReply(reply, offered, scenario.expected, toolOutput)),
          ...correction,
        };
        results.push(result);
        options.onSample?.(result);
      }
    }
  }
  return results;
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "-" : `${Math.round((part / whole) * 100)}%`;
}

/** A plain-text table of the summaries, for the CLI. */
export function formatSummaries(summaries: ComplianceSummary[]): string {
  const header = ["scenario", "model", "n", "on task", "after note", "well-formed", "call only", "failures"];
  const rows = summaries.map((s) => {
    const failures = COMPLIANCE_OUTCOMES.filter((o) => o !== "expected_call" && o !== "other_call" && s.counts[o] > 0)
      .map((o) => `${o} ${s.counts[o]}`)
      .concat(
        Object.entries(s.afterCorrectionCounts)
          .filter(([o]) => o !== "expected_call" && o !== "other_call")
          .map(([o, n]) => `after note: ${o} ${n}`),
      )
      .concat(s.errors > 0 ? [`errors ${s.errors}`] : []);
    return [
      s.scenarioId,
      s.model,
      String(s.samples),
      percent(s.onTask, s.samples),
      s.corrected > 0 ? percent(s.onTaskAfterCorrection, s.samples) : "-",
      percent(s.wellFormed, s.samples),
      percent(s.strict, s.samples),
      failures.join(", ") || "-",
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}
