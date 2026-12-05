import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { getAgent } from "./agentManager.js";
import { streamAgentChat } from "./chatService.js";
import {
  cancelExecution,
  confirmExecution,
  getExecution,
  listExecToolsWithStatus,
  listExecutions,
  rejectExecution,
  requestExecution,
} from "./toolManager.js";
import { getStatus as getRagStatus, search as searchKnowledgeBase } from "./knowledgeBase.js";
import { getMcpTool, listMcpTools } from "./mcpClient.js";
import { logActivity } from "./activityLog.js";
import { executionContaining } from "./reportEvidence.js";
import {
  createAgentFinding,
  getFinding,
  getMissionFindings,
  getTechnologies,
  lookupCvesByKeyword,
  validateFinding,
} from "./findingsManager.js";
import { upsertAsset } from "./assetManager.js";
import { listMissionIds, readMissionJson, writeMissionJson } from "./missionStore.js";
import { getMission, onMissionDeleted } from "./missionManager.js";
import { AgentNotFoundError, InvalidTaskStateError, RequestCancelledError, TaskNotFoundError } from "./errors.js";
import type { ChatMessage } from "../types/ollama.js";
import type { ExecutionRecord } from "../types/execTool.js";
import type { RagSearchResult } from "../types/rag.js";
import type { AgentWithStatus } from "../types/agent.js";
import { FINDING_SEVERITIES, FINDING_TYPES } from "../types/finding.js";
import type { Finding, FindingCreateInput, FindingSeverity, FindingType } from "../types/finding.js";
import { ASSET_STATUSES, ASSET_TYPES } from "../types/asset.js";
import type { Asset, AssetCreateInput, AssetType } from "../types/asset.js";
import type { Mission } from "../types/mission.js";

/** A read-only pseudo-tool, not a registered ExecTool - it's an in-process vector search over the
 * knowledge base (see services/knowledgeBase.ts), not an OS command, so it doesn't go through
 * toolManager.ts/requestExecution and deliberately skips the human-confirmation gate every real
 * ExecTool requires (nothing runs, nothing touches the filesystem beyond the pre-built index). */
const SEARCH_KNOWLEDGE_BASE_TOOL = "search_knowledge_base";

/** A second read-only pseudo-tool, same structural pattern as SEARCH_KNOWLEDGE_BASE_TOOL - lets an
 * agent pull already-known, structured findings for this mission (see services/findingsManager.ts)
 * instead of re-scanning or parsing raw tool output itself. */
const QUERY_FINDINGS_TOOL = "query_findings";

/** A third pseudo-tool, same structural pattern - looks up known CVEs for a technology from the
 * public NVD database (see services/cveLookup.ts). Unlike the other two pseudo-tools this makes a
 * real, rate-limited network request (the only outbound internet call anywhere in 8Rack), so it's
 * genuinely async and can take a few seconds - still bypasses human confirmation since it's a
 * read-only public lookup, not a destructive local action. */
const LOOKUP_CVES_TOOL = "lookup_cves";

/**
 * A real ExecTool (tee), not a pseudo-tool - still goes through the normal requestExecution/
 * confirm flow, human approval and all. Called out separately because its argument *shape* needs
 * translation: the plain-text {"tool", "arguments"} convention every tool speaks has no `stdin`
 * field, but tee's actual content comes from stdin, not argv - `write_file`'s own `usageHint`
 * (tools/exec/builtins.ts) tells the model to reply with `arguments: [path, content]`, and
 * splitWriteFileContent below is what turns that two-element convention into the real
 * ToolRequestBody shape (`arguments: [path], stdin: content`) right before requestExecution is
 * called. See toolManager.ts#requestExecution's resolvedCommand annotation for how the confirming
 * human still gets *some* visibility into a stdin-carrying execution without the content itself
 * being persisted into the (listable) execution history.
 */
const WRITE_FILE_TOOL_ID = "write_file";

function splitWriteFileContent(toolRequest: {
  tool: string;
  arguments: string[];
}): { arguments: string[]; stdin: string | undefined } {
  // The local tool, or a tool server's write_file (`<server>.write_file`), which takes the same shape.
  const isWriteFile = toolRequest.tool === WRITE_FILE_TOOL_ID || getMcpTool(toolRequest.tool)?.toolName === WRITE_FILE_TOOL_ID;
  if (!isWriteFile) return { arguments: toolRequest.arguments, stdin: undefined };
  const [path, content] = toolRequest.arguments;
  return { arguments: path !== undefined ? [path] : [], stdin: content };
}

/** A fourth pseudo-tool - lets an agent record a structured Finding directly (see
 * services/findingsManager.ts#createAgentFinding) instead of only describing one in plain text,
 * the headline ask behind the Findings & Evidence System task. Same structural pattern as the
 * other three, but genuinely mutates mission state (it's not read-only) - still skips human
 * confirmation, same reasoning as a human being able to log a finding manually via
 * POST /api/missions/:id/findings with no gate: it records data, it doesn't run anything. Always
 * listed (no precondition like the other three, which only appear once there's something to
 * query/look up). */
const CREATE_FINDING_TOOL = "create_finding";

/** A fifth pseudo-tool, same structural pattern as CREATE_FINDING_TOOL - lets an agent register or
 * update an Asset Inventory entry directly (see services/assetManager.ts#upsertAsset) for plain
 * recon with no accompanying finding to log (e.g. "found subdomain api.example.com, nothing
 * interesting there yet"). Findings that *do* correspond to an asset type (domain/subdomain/port/
 * service/technology/api) already mirror into the inventory automatically via
 * findingsManager.ts#mirrorAssetFromFinding - this tool is for the no-finding case only. */
const UPSERT_ASSET_TOOL = "upsert_asset";

/** A sixth pseudo-tool, same structural pattern - the Finding Validation pipeline's terminal step
 * (see services/findingsManager.ts#validateFinding). Lets the Vulnerability Validator agent (or any
 * agent asked to review a finding) record a real verdict - confirmed/false_positive/duplicate - with
 * its reasoning captured as a traceable EvidenceItem, instead of only describing its assessment in
 * plain text. Never automatically applied to an agent's own create_finding output - a human/validator
 * action, matching the factory spec's "do not automatically mark AI-generated claims as confirmed". */
const VALIDATE_FINDING_TOOL = "validate_finding";
const RECORDING_TOOLS = new Set([CREATE_FINDING_TOOL, UPSERT_ASSET_TOOL, VALIDATE_FINDING_TOOL]);

/**
 * The placeholders in the recording tools' worked examples. The examples used to be concrete (a
 * reflected XSS on /search?q), and a 7b validator recorded that example's notes word for word as its
 * verdict on an exposed .env file. Placeholders show the format without content worth copying, and a
 * recording call that still carries one is refused (copiedExamplePlaceholder) - the compliance harness
 * counts the same strings (toolCallCompliance.ts).
 */
export const EXAMPLE_PLACEHOLDERS = {
  title: "what the tool output shows, in a few words",
  description: "what you found and where",
  target: "the host or URL from the tool output",
  value: "the path, port or parameter it is about",
  evidence: "the lines of tool output that show it",
  assetValue: "the subdomain the tool output lists",
  notes: "the command you ran and what its output showed",
} as const;

/** The refusal for a recording call that copied an example placeholder instead of filling it in. */
function copiedExamplePlaceholder(tool: string, args: string[]): string | undefined {
  const text = args.join("\n");
  const copied = Object.values(EXAMPLE_PLACEHOLDERS).find((placeholder) => text.includes(placeholder));
  if (!copied) return undefined;
  return JSON.stringify({
    tool,
    status: "failed",
    success: false,
    message:
      `Not recorded: "${copied}" is a placeholder from the tool's example, not something you found. ` +
      "Fill in every field from this task's own tool output - if no output shows it, don't record it.",
  });
}

/** The only agent offered validate_finding. Any agent could call it before, and the Web Analyzer
 * confirmed and re-rated findings on its own while enumerating. */
export const VALIDATOR_AGENT_ID = "vulnerability-validator";

/** A pseudo-tool's successful result. Its text goes to the model once - an earlier version also sent
 * the same records as `parsedOutput`, doubling the tokens for no new information. */
function pseudoToolResult(tool: string, stdout: string): string {
  return JSON.stringify({ tool, status: "completed", success: true, exitCode: 0, stdout: truncateForTranscript(stdout), stderr: "" });
}

/** Called with each piece of the agent's reply text as it streams in, for a live "thinking" UX. */
export type ChunkListener = (content: string) => void;

export type TaskStatus =
  | "running"
  | "waiting_confirmation"
  | "waiting_guidance"
  | "completed"
  | "failed"
  | "cancelled"
  | "max_executions_reached"
  | "max_time_reached";

export interface ToolRequest {
  tool: string;
  arguments: string[];
}

export interface OrchestratorTask {
  id: string;
  missionId: string;
  agentId: string;
  /** Overrides the agent's configured model for every step of this task - the agent's own model
   * stays its default; this is a per-task choice made at creation time. */
  model?: string;
  objective: string;
  /** user/assistant/tool turns only — the agent's systemPrompt + tools preamble are injected fresh each call. */
  messages: ChatMessage[];
  status: TaskStatus;
  toolExecutionIds: string[];
  /** Every tool call attempted, record-only ones included. */
  toolCallCount: number;
  /** The share of `toolCallCount` that went to RECORDING_TOOLS, which have their own cap. Missing on
   * tasks saved before it existed, where every call counted against MAX_ORCHESTRATOR_TOOL_CALLS. */
  recordCallCount?: number;
  /** How many times this task's final reply was sent back because it wrote a finding or verdict as
   * text instead of recording it (see recordingCorrection). Capped by MAX_RECORDING_CORRECTIONS. */
  recordingCorrections?: number;
  /** Further calls from a reply that requested several, run in order before the model is asked
   * again. Dropped when a human rejects one, a run fails or a human steers the task, since those
   * change what the agent should do next. */
  queuedToolCalls?: ToolRequest[];
  pendingExecutionId?: string;
  /** Earlier runs in this mission whose recorded output answered one of this task's requests instead
   * of running the same command again (see findReusableRun). A verdict can rest on them too. */
  reusedExecutionIds?: string[];
  finalResponse?: string;
  error?: string;
  /** Time spent actually generating, accumulated across every advance() run - what
   * env.maxOrchestratorTaskTimeMs bounds. Wall-clock age would count however long the task sat
   * waiting on a human: a tool approved 11 minutes after it was requested could never continue. */
  activeMs?: number;
  createdAt: number;
  updatedAt: number;
}

const tasks = new Map<string, OrchestratorTask>();
const TASKS_FILE = "orchestrator-tasks.json";

/** Same pattern as toolManager.ts's runningControllers - lets cancelTask abort a same-task
 * advance() loop that's actually in flight right now, independent of the signal the *creating*
 * request happened to pass in (which only ever reaches that one call - a cancel arriving from a
 * different connection, or cancelPlan, previously had no way to reach a running generation at
 * all). See advanceTask below and the "cancelTask doesn't abort in-flight generation" audit finding. */
const runningTaskControllers = new Map<string, AbortController>();
/** When the current advanceTask run started, per task - see OrchestratorTask.activeMs. */
const runStartedAt = new Map<string, number>();

function activeTimeMs(task: OrchestratorTask): number {
  const started = runStartedAt.get(task.id);
  return (task.activeMs ?? 0) + (started === undefined ? 0 : Date.now() - started);
}

function missionTasks(missionId: string): OrchestratorTask[] {
  return [...tasks.values()].filter((t) => t.missionId === missionId).sort((a, b) => b.createdAt - a.createdAt);
}

// See missionManager.ts#onMissionDeleted - a deleted mission's tasks must stop returning from
// listTasks/getTask, and a still-running one must actually be aborted so it can't resurrect the
// just-deleted directory via a later persistTasks() call.
onMissionDeleted((missionId) => {
  clearTimeout(persistTimers.get(missionId));
  persistTimers.delete(missionId);
  for (const [id, task] of tasks) {
    if (task.missionId !== missionId) continue;
    runningTaskControllers.get(id)?.abort();
    runningTaskControllers.delete(id);
    tasks.delete(id);
  }
});

async function persistTasks(missionId: string): Promise<void> {
  await writeMissionJson(missionId, TASKS_FILE, missionTasks(missionId));
}

/** Before this, a task was written only when a whole advanceTask run ended, so a crash mid-run lost
 * every step of it. Now each step (and every status change, via touch) schedules a write; writes
 * within PERSIST_DEBOUNCE_MS of each other coalesce into one, since a run of pseudo-tool calls can
 * change the task many times a second. */
const PERSIST_DEBOUNCE_MS = 250;
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function schedulePersist(missionId: string): void {
  if (persistTimers.has(missionId)) return;
  const timer = setTimeout(() => {
    persistTimers.delete(missionId);
    void persistTasks(missionId).catch((err) => console.error("[orchestrator] persist failed:", err));
  }, PERSIST_DEBOUNCE_MS);
  timer.unref?.();
  persistTimers.set(missionId, timer);
}

/** Hydrates in-memory tasks from disk - called once at server startup so task history survives a
 * restart instead of only being written-through from that point on. */
export async function loadTasksFromDisk(): Promise<void> {
  const missionIds = await listMissionIds();
  for (const missionId of missionIds) {
    const missionTasksOnDisk = await readMissionJson<OrchestratorTask>(missionId, TASKS_FILE);
    for (const task of missionTasksOnDisk) {
      // Whatever was driving a "running" task died with the old process, and nothing else would
      // ever settle it. A task paused on a human stays resumable as-is.
      if (task.status === "running") {
        task.status = "failed";
        task.error = "The backend restarted while this task was running.";
      }
      tasks.set(task.id, task);
    }
  }
}

/**
 * Describes the available tools and the exact JSON shape the agent must respond with to request
 * one — distinct from Ollama's native tool_calls convention (used by the streamChatWithTools
 * path): this is a plain-text convention the Orchestrator itself parses out of the agent's reply,
 * matching the task spec's standardized Tool Request format exactly.
 *
 * When `agent.execTools` is set, only those exec tools are listed — an undirected agent (the
 * field omitted) still sees every enabled tool, matching the pre-allowlist behavior.
 */

/** Prepended to the preamble when the mission has any mission fields set (see types/mission.ts) -
 * omitted entirely for a plain mission with none configured, to avoid noise on the common case.
 * Explicitly tells the agent that scope is enforced, not just advisory - see
 * toolManager.ts#requestExecution/scopeMatcher.ts, which is what actually blocks a violation;
 * this text alone is not the enforcement mechanism, just makes the agent aware of it upfront. */
function buildMissionContextLines(mission: Mission | undefined): string[] {
  if (!mission) return [];
  const hasContext =
    !!mission.description || !!mission.status || !!mission.scope?.length || !!mission.outOfScope?.length || !!mission.rules;
  if (!hasContext) return [];

  const lines = [`Mission: ${mission.name}${mission.status ? ` (status: ${mission.status})` : ""}`];
  if (mission.description) lines.push(`Description: ${mission.description}`);
  if (mission.scope?.length) lines.push(`Scope (authorized targets): ${mission.scope.join(", ")}`);
  if (mission.outOfScope?.length) lines.push(`Out of scope (never target these): ${mission.outOfScope.join(", ")}`);
  if (mission.rules) lines.push(`Rules of engagement: ${mission.rules}`);
  lines.push("Tool executions against a target outside this scope are automatically blocked.");
  return lines;
}

/** What the preamble normally reads from the mission's live state. The tool-call compliance harness
 * (toolCallCompliance.ts) passes it instead, so it sees the same catalog a real order would without a
 * mission on disk. */
export interface PreambleContext {
  mission?: Mission;
  hasFindings: boolean;
  hasTechnologies: boolean;
}

export async function buildToolsPreamble(
  agentId: string,
  agent: AgentWithStatus | undefined,
  missionId: string,
  context?: PreambleContext,
): Promise<string> {
  const allowed = agent?.execTools;
  // Only what can really run: a local model offered a tool that isn't installed will pick it, and the
  // failed request pauses the whole task for a human.
  const lines = listExecToolsWithStatus()
    .filter((t) => t.enabled && t.availability === "available")
    .filter((t) => allowed === undefined || allowed.includes(t.id))
    .map((t) => `- ${t.id}: ${t.description}${t.usageHint ? ` ${t.usageHint}` : ""}`);

  // Enabled MCP tools (services/mcpClient.ts) run on a scanning host but go through the exact same
  // request -> approval -> scope-checked execution path as a local tool (toolManager.ts), so they
  // join the same catalog. A discovered tool stays off this list until a human enables it, and the
  // same execTools allowlist gates them - a directed agent must name the "<server>.<tool>" id.
  const mcpLines = listMcpTools()
    // Not installed on the scanning host: offering it would only produce a failed request, as above.
    .filter((t) => t.enabled && t.installed !== false)
    .filter((t) => allowed === undefined || allowed.includes(t.id))
    .map(
      (t) =>
        `- ${t.id}: ${t.description} Runs on a scanning host and needs human approval; its target must be in ` +
        `mission scope. arguments is the argv to pass, e.g. {"tool": "${t.id}", "arguments": ["<arg1>", "<arg2>"]}.`,
    );
  // A tool server runs in its own workspace folder and refuses any path outside it. Agents told about a
  // missing file used to guess absolute paths (/workspace/wordlists/...), so say it once for all of them.
  // 8Rack doesn't know the folder's absolute path, and doesn't need to: relative paths resolve in it.
  if (mcpLines.length) {
    mcpLines.push(
      "  (File paths in arguments to the <server>.<tool> tools above are on that scanning host, not this " +
        "machine: give them relative to its workspace folder, e.g. wordlists/common.txt. Absolute paths and " +
        "paths outside that folder are refused, and a file in this machine's workspace may not exist there.)",
    );
  }

  const ragStatus = getRagStatus();
  const knowledgeBaseLine =
    ragStatus.chunkCount > 0
      ? `- ${SEARCH_KNOWLEDGE_BASE_TOOL}: Semantic search over the indexed workspace codebase - ` +
        'arguments should be a single-element array containing your search query, e.g. ' +
        `{"tool": "${SEARCH_KNOWLEDGE_BASE_TOOL}", "arguments": ["how is authentication handled"]}. ` +
        "Returns the most relevant code snippets. Read-only and does not require approval - prefer " +
        "this over grep/read_file when you're not sure which file to look in."
      : undefined;

  const findingsLine =
    (context ? context.hasFindings : getMissionFindings(missionId).length > 0)
      ? `- ${QUERY_FINDINGS_TOOL}: Query structured findings already discovered for this mission ` +
        "(ports, technologies, domains, vulnerabilities, etc.) instead of re-scanning or parsing raw " +
        'tool output yourself. Arguments: [] for every finding, a single-element array with a type ' +
        'to filter, e.g. {"tool": "' +
        QUERY_FINDINGS_TOOL +
        '", "arguments": ["port"]}, or a finding id for its full description and evidence. Read-only and ' +
        "does not require approval - prefer this over rerunning a scan you've already run."
      : undefined;

  const cveLine =
    (context ? context.hasTechnologies : getTechnologies(missionId).length > 0)
      ? `- ${LOOKUP_CVES_TOOL}: Look up known CVEs for a technology/product from the public NVD ` +
        'database - arguments should be a single-element array with the product name, e.g. ' +
        `{"tool": "${LOOKUP_CVES_TOOL}", "arguments": ["nginx"]}. This makes a real network request ` +
        "to nvd.nist.gov and can take a few seconds. Read-only and does not require approval."
      : undefined;

  const createFindingLine =
    `- ${CREATE_FINDING_TOOL}: Record a structured finding for this mission instead of only ` +
    "describing one in your reply. Arguments should be a single-element array containing one JSON " +
    'object encoded as a string, e.g. {"tool": "' +
    CREATE_FINDING_TOOL +
    `", "arguments": ["{\\"type\\":\\"potential_vulnerability\\",\\"severity\\":\\"<severity>\\",` +
    `\\"title\\":\\"<${EXAMPLE_PLACEHOLDERS.title}>\\",\\"description\\":\\"<${EXAMPLE_PLACEHOLDERS.description}>\\",` +
    `\\"target\\":\\"<${EXAMPLE_PLACEHOLDERS.target}>\\",\\"value\\":\\"<${EXAMPLE_PLACEHOLDERS.value}>\\",` +
    `\\"evidence\\":\\"<${EXAMPLE_PLACEHOLDERS.evidence}>\\"}"]} - replace every <...> with what this task's ` +
    "tool output actually shows. Required: type, severity, title, " +
    "description, target, value, and evidence - the exact lines of a tool run's output in this mission that " +
    "show it, copied character for character; a finding whose evidence no tool output contains is refused. " +
    `Valid types: ${VALID_FINDING_TYPES.join(", ")}. Valid severities: ` +
    `${VALID_SEVERITIES.join(", ")}. Optional: parameter, impact, reproductionSteps, ` +
    "confidence (0-1), tags (array of strings). Never use type \"confirmed_vulnerability\" yourself - " +
    'always "potential_vulnerability", a human/validator promotes it. Does not require approval - ' +
    "it records data, it doesn't execute anything.";

  const upsertAssetLine =
    `- ${UPSERT_ASSET_TOOL}: Register or update an entry in the mission's Asset Inventory - use this ` +
    "when you discover a domain/subdomain/URL/IP/port/service/API/technology with no accompanying " +
    "finding to log (plain recon, nothing interesting yet). Arguments should be a single-element " +
    'array containing one JSON object encoded as a string, e.g. {"tool": "' +
    UPSERT_ASSET_TOOL +
    `", "arguments": ["{\\"type\\":\\"subdomain\\",\\"value\\":\\"<${EXAMPLE_PLACEHOLDERS.assetValue}>\\"}"]}. Required: ` +
    `type, value. Valid types: ${VALID_ASSET_TYPES.join(", ")} - a path or file on a web server is a ` +
    'url, e.g. "http://example.com/admin". Optional: status ("active"|"inactive"|' +
    '"unverified", defaults to "active"), metadata (object). Re-registering the same (type, value) ' +
    "updates the existing asset instead of duplicating it. Does not require approval - it records " +
    "data, it doesn't execute anything.";

  const validateFindingLine =
    `- ${VALIDATE_FINDING_TOOL}: Record your verdict on a finding you've been asked to review - is it ` +
    "reproducible, is the target actually in scope, is the evidence sufficient, is the impact " +
    "realistic, is it likely a duplicate, and what severity fits. Arguments should be a single-element " +
    'array containing one JSON object encoded as a string, e.g. {"tool": "' +
    VALIDATE_FINDING_TOOL +
    `", "arguments": ["{\\"findingId\\":\\"<the finding's id>\\",\\"verdict\\":\\"<verdict>\\",` +
    `\\"notes\\":\\"<${EXAMPLE_PLACEHOLDERS.notes}>\\"}"]} - write the notes from this task's own tool output. ` +
    'Required: findingId, verdict (one of "confirmed", "false_positive", "duplicate"), notes (your ' +
    'reasoning - always required, even for a false_positive/duplicate verdict). A "duplicate" also needs ' +
    '"duplicateOf": the id of the earlier finding in this mission it repeats, from query_findings - with no ' +
    "such finding it isn't a duplicate. Optional: severity " +
    `(one of ${VALID_SEVERITIES.join(", ")}) if your review changes it. Reproduce the finding with a real ` +
    "tool before confirming it - \"confirmed\" is refused until this task has a completed tool run, and " +
    "any other verdict given without one is shown to the human as unverified. Does not require approval - it records data, it doesn't execute anything.";

  let mission: Mission | undefined = context?.mission;
  if (!context) {
    try {
      mission = await getMission(missionId);
    } catch (err) {
      console.error(`[orchestrator] failed to load mission "${missionId}" for mission context:`, err);
    }
  }
  const missionLines = buildMissionContextLines(mission);

  return [
    ...(missionLines.length ? [...missionLines, ""] : []),
    "You have access to the following tools. To use one, respond with ONLY a single JSON object",
    'of the exact form {"tool": "<tool id>", "arguments": ["<arg1>", "<arg2>", ...]} and nothing',
    "else - no explanation, no markdown code fences, no extra text before or after it.",
    "Results come back to you in the next message - never write a tool's result yourself.",
    "Ports, services and paths a scanner reports are recorded as findings and assets automatically, so",
    "don't record those again - use the recording tools for what you work out yourself.",
    "Every tool execution requires human approval before it runs, so only request a tool when you",
    "actually need its output to proceed.",
    "If you don't need a tool, respond normally in plain text with your answer - that ends the task.",
    "",
    "Available tools:",
    ...lines,
    ...mcpLines,
    ...(knowledgeBaseLine ? [knowledgeBaseLine] : []),
    ...(findingsLine ? [findingsLine] : []),
    ...(cveLine ? [cveLine] : []),
    createFindingLine,
    upsertAssetLine,
    ...(agentId === VALIDATOR_AGENT_ID ? [validateFindingLine] : []),
  ].join("\n");
}

/** The fields only a tool's result carries. A model that has seen a few results will sometimes write
 * one itself - that names a tool too, but it's a claim about a run that never happened, not a request. */
function isToolResultShape(parsed: object): boolean {
  return "tool" in parsed && ["success", "exitCode", "stdout"].some((field) => field in parsed);
}

function tryParseCandidate(candidate: string): ToolRequest | undefined {
  try {
    const parsed = JSON.parse(candidate) as { tool?: unknown; arguments?: unknown };
    if (typeof parsed.tool !== "string" || isToolResultShape(parsed)) return undefined;
    const rawArgs = parsed.arguments ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.some((a) => a === null)) return undefined;
    // Local models routinely send ["-p", 80], or an unencoded object for create_finding's "JSON
    // object encoded as a string" argument. The intent is unambiguous, and not recognizing it would
    // silently turn the tool call into the task's "final answer".
    const args = rawArgs.map((a: unknown) => (typeof a === "string" ? a : typeof a === "object" ? JSON.stringify(a) : String(a)));
    return { tool: parsed.tool, arguments: args };
  } catch {
    // Not valid JSON, or not a tool-request shape.
  }
  return undefined;
}

/** Every top-level balanced {...} span in the text, in order - brace-counting that ignores braces
 * inside JSON strings. Not a JSON parser: tryParseCandidate decides whether a span is actually one. */
function balancedObjectSpans(text: string): string[] {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (depth > 0 && c === '"') {
      inString = true;
    } else if (c === "{") {
      if (depth++ === 0) start = i;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      spans.push(text.slice(start, i + 1));
    }
  }
  return spans;
}

/**
 * Despite the preamble instructing "respond with ONLY the JSON object", models often still
 * prepend a sentence ("Sure, here's the call:") even when told not to. Try the strict case first
 * (whole reply, optionally fenced, is the JSON), then fall back to every balanced object in the reply
 * that is a tool request - models also routinely emit several calls at once, and all of them are
 * returned, in order and without exact repeats (see OrchestratorTask.queuedToolCalls).
 */
export function parseToolRequests(text: string): ToolRequest[] {
  const trimmed = text.trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const strict = tryParseCandidate(fence ? fence[1].trim() : trimmed);
  if (strict) return [strict];

  const requests = new Map<string, ToolRequest>();
  for (const span of balancedObjectSpans(trimmed)) {
    const candidate = tryParseCandidate(span);
    if (candidate) requests.set(JSON.stringify(candidate), candidate);
  }
  return [...requests.values()];
}

export function parseToolRequest(text: string): ToolRequest | undefined {
  return parseToolRequests(text)[0];
}

/** Whether a reply with no tool request in it is the model writing a tool's result itself - never a
 * final answer, even though it would otherwise read as one. */
export function claimsToolResult(reply: string): boolean {
  if (reply.includes("<tool_response>")) return true;
  return balancedObjectSpans(reply).some((span) => {
    try {
      const parsed: unknown = JSON.parse(span);
      return typeof parsed === "object" && parsed !== null && isToolResultShape(parsed);
    } catch {
      return false;
    }
  });
}

/** How many times one task's reply is sent back for writing a finding or verdict as text. One is
 * usually enough for a small model to resend it as a tool call; past that it's not going to. */
const MAX_RECORDING_CORRECTIONS = 2;

/** Whether a parsed JSON value is, or holds (one level down, e.g. {"findings": [...]}), a finding or a
 * verdict written out instead of passed to a tool. A tool request or result has a `tool` key; this
 * shape doesn't. */
function writtenRecord(value: unknown, depth = 0): "finding" | "verdict" | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = writtenRecord(item, depth);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== "object" || value === null || "tool" in value) return undefined;
  if ("findingId" in value && "verdict" in value) return "verdict";
  if ("severity" in value && ("title" in value || "type" in value)) return "finding";
  if (depth > 0) return undefined;
  for (const nested of Object.values(value)) {
    const found = writtenRecord(nested, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * The note to send back when a reply that would end the task has written a finding or a verdict
 * instead of recording it, or undefined to let it end. Small models write findings as markdown JSON
 * with no tool call (one was an invented XSS), and validators reason to a verdict and stop in prose.
 * Either way nothing is recorded, and the next order starts from a gap. One more turn usually turns
 * it into a real call, and the note says to drop any claim no tool output shows.
 */
/** The first finding or verdict a reply writes out as JSON instead of passing to a tool, if any. */
export function writtenRecordIn(reply: string): "finding" | "verdict" | undefined {
  for (const span of balancedObjectSpans(reply)) {
    try {
      const written = writtenRecord(JSON.parse(span));
      if (written) return written;
    } catch {
      // Not JSON - prose with braces in it.
    }
  }
  return undefined;
}

function recordingCorrection(task: OrchestratorTask, reply: string): string | undefined {
  if ((task.recordingCorrections ?? 0) >= MAX_RECORDING_CORRECTIONS) return undefined;
  return recordingCorrectionNote(task.agentId, task.messages, reply);
}

/** recordingCorrection without the per-task cap - also what the compliance harness replays. */
export function recordingCorrectionNote(agentId: string, messages: ChatMessage[], reply: string): string | undefined {
  const written = writtenRecordIn(reply);
  if (written === "finding") {
    return (
      `Nothing was recorded: your reply describes a finding as JSON but doesn't call ${CREATE_FINDING_TOOL}. ` +
      "Record only what a tool's output in this task actually shows - reply with " +
      `{"tool": "${CREATE_FINDING_TOOL}", "arguments": ["<the finding object, encoded as a string>"]} for each one. ` +
      "Drop any finding no tool output supports. If there is nothing to record, answer in plain text without the JSON."
    );
  }

  // A validator that never called validate_finding at all - not one whose call was refused, which has
  // already been told why and what to do instead.
  const triedVerdict = messages.some(
    (m) => m.role === "assistant" && parseToolRequests(m.content).some((r) => r.tool === VALIDATE_FINDING_TOOL),
  );
  if (agentId === VALIDATOR_AGENT_ID && !triedVerdict) {
    return (
      `No verdict was recorded: call ${VALIDATE_FINDING_TOOL} with your verdict and notes before you finish - ` +
      'reply with {"tool": "' +
      VALIDATE_FINDING_TOOL +
      '", "arguments": ["<{findingId, verdict, notes} encoded as a string>"]}. ' +
      '"confirmed" needs a completed tool run in this task; if you couldn\'t reproduce it, record "false_positive".'
    );
  }

  // Nothing answers mid-order: a question at the end of a reply only ends the work order there. Seen
  // live from the Web Analyzer.
  if (/\?\s*$/.test(reply.trim())) {
    return (
      "Nobody answers questions during a work order - this reply would end it unanswered. Decide yourself: " +
      "request the tool you need, record what a tool's output showed, or finish with a plain summary of what you found."
    );
  }
  return undefined;
}

async function collectAgentReply(
  agentId: string,
  agent: AgentWithStatus | undefined,
  missionId: string,
  messages: ChatMessage[],
  model?: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<string> {
  let content = "";
  const toolsPreamble = await buildToolsPreamble(agentId, agent, missionId);
  for await (const chunk of streamAgentChat({ agentId, messages, model, toolsPreamble }, signal)) {
    const piece = chunk.message?.content ?? "";
    if (piece) onChunk?.(piece);
    content += piece;
  }
  return content;
}

function touch(task: OrchestratorTask): void {
  task.updatedAt = Date.now();
  schedulePersist(task.missionId);
}

function formatKnowledgeBaseResults(results: RagSearchResult[]): string {
  if (results.length === 0) return "(no relevant chunks found)";
  return results
    .map((r) => `${r.filePath}:${r.startLine}-${r.endLine} (score ${r.score.toFixed(3)})\n${r.text}`)
    .join("\n\n---\n\n");
}

/**
 * Runs the search_knowledge_base pseudo-tool and returns a tool-result message body shaped like
 * every other tool result (see resumeTask below) - {tool, status, success, exitCode, stdout,
 * parsedOutput} - purely so OrchestratorTaskView's existing generic tool-result rendering handles
 * it with zero frontend changes, even though there's no real exit code/stdout involved.
 */
async function runKnowledgeBaseSearch(args: string[]): Promise<string> {
  const query = args.join(" ").trim();

  if (getRagStatus().chunkCount === 0) {
    return JSON.stringify({
      tool: SEARCH_KNOWLEDGE_BASE_TOOL,
      status: "failed",
      success: false,
      message: "The knowledge base hasn't been indexed yet - reindex it from the Tools view first.",
    });
  }
  if (!query) {
    return JSON.stringify({
      tool: SEARCH_KNOWLEDGE_BASE_TOOL,
      status: "failed",
      success: false,
      message: "search_knowledge_base requires a non-empty query in arguments.",
    });
  }

  try {
    const results = await searchKnowledgeBase(query);
    return pseudoToolResult(SEARCH_KNOWLEDGE_BASE_TOOL, formatKnowledgeBaseResults(results));
  } catch (err) {
    return JSON.stringify({
      tool: SEARCH_KNOWLEDGE_BASE_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Knowledge base search failed",
    });
  }
}

const VALID_FINDING_TYPES: readonly string[] = FINDING_TYPES;
const VALID_SEVERITIES: readonly string[] = FINDING_SEVERITIES;
const VALID_ASSET_TYPES: readonly string[] = ASSET_TYPES;
const VALID_ASSET_STATUSES: readonly string[] = ASSET_STATUSES;

/** Parses a pseudo-tool's single JSON-string argument. `JSON.parse("null")`/`"[]"` succeed but aren't
 * the object every caller destructures - null would throw out of the tool-result error path. */
function parseJsonObjectArg(toolId: string, raw: string | undefined): { obj: Record<string, unknown> } | { error: string } {
  if (!raw) return { error: `${toolId} requires a single-element array containing a JSON object string.` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: `${toolId}'s argument is not valid JSON.` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: `${toolId}'s argument must be a JSON object.` };
  }
  return { obj: parsed as Record<string, unknown> };
}

function formatFindingsResults(results: Finding[]): string {
  if (results.length === 0) return "(no findings recorded yet)";
  return results
    .map((f) => `${f.id} [${f.severity}] ${f.type} — ${f.title} (target: ${f.target}, value: ${f.value}, status: ${f.status})`)
    .join("\n");
}

const MAX_EVIDENCE_CHARS = 600;

/** One finding in full - what a validator needs to judge it, which the one-line list leaves out. */
function formatFindingDetail(f: Finding): string {
  const clip = (text: string) => (text.length > MAX_EVIDENCE_CHARS ? `${text.slice(0, MAX_EVIDENCE_CHARS)}…` : text);
  const lines = [
    `${f.title} (id: ${f.id})`,
    `type: ${f.type}, severity: ${f.severity}, status: ${f.status}, confidence: ${f.confidence}, source: ${f.source} (${f.tool})`,
    `target: ${f.target}`,
    `value: ${f.value}`,
    ...(f.parameter ? [`parameter: ${f.parameter}`] : []),
    `description: ${f.description}`,
    ...(f.impact ? [`impact: ${f.impact}`] : []),
    ...(f.reproductionSteps ? [`reproduction steps: ${f.reproductionSteps}`] : []),
    `evidence (${f.evidence.length}):`,
    ...f.evidence.map((e) => `- ${e.type}${e.executionId ? ` from execution ${e.executionId}` : ""}${e.agentId ? ` by ${e.agentId}` : ""}: ${clip(e.content)}`),
  ];
  return lines.join("\n");
}

/**
 * Runs the query_findings pseudo-tool, same shape/rationale as runKnowledgeBaseSearch above -
 * returns a tool-result message body shaped like every other tool result so the existing
 * generic tool-result UI renders it with zero frontend changes.
 */
function runFindingsQuery(missionId: string, args: string[]): string {
  const filter = args[0]?.trim();
  const byId = filter ? getMissionFindings(missionId).find((f) => f.id === filter) : undefined;
  if (byId) return pseudoToolResult(QUERY_FINDINGS_TOOL, formatFindingDetail(byId));

  if (filter && !VALID_FINDING_TYPES.includes(filter as FindingType)) {
    return JSON.stringify({
      tool: QUERY_FINDINGS_TOOL,
      status: "failed",
      success: false,
      message: `"${filter}" isn't a finding id in this mission or a known finding type. Valid types: ${VALID_FINDING_TYPES.join(", ")}.`,
    });
  }

  const results = filter ? getMissionFindings(missionId).filter((f) => f.type === filter) : getMissionFindings(missionId);
  return pseudoToolResult(QUERY_FINDINGS_TOOL, formatFindingsResults(results));
}

/** Parses/validates the create_finding pseudo-tool's single JSON-string argument into a
 * FindingCreateInput, or returns an error string explaining exactly what's wrong - fed back to the
 * agent as a tool result, same recover-and-retry loop as an invalid ExecTool argument. */
function parseCreateFindingArgs(args: string[]): { input: FindingCreateInput } | { error: string } {
  const parsedArg = parseJsonObjectArg(CREATE_FINDING_TOOL, args[0]);
  if ("error" in parsedArg) return parsedArg;
  const { obj } = parsedArg;

  const { type, severity, title, description, target, value, parameter, impact, reproductionSteps, evidence, confidence, tags } =
    obj;

  if (typeof type !== "string" || !VALID_FINDING_TYPES.includes(type as FindingType)) {
    return { error: `"type" must be one of: ${VALID_FINDING_TYPES.join(", ")}.` };
  }
  if (type === "confirmed_vulnerability") {
    return {
      error:
        'type "confirmed_vulnerability" cannot be set directly - use "potential_vulnerability"; a human/validator promotes it.',
    };
  }
  if (typeof severity !== "string" || !VALID_SEVERITIES.includes(severity as FindingSeverity)) {
    return { error: `"severity" must be one of: ${VALID_SEVERITIES.join(", ")}.` };
  }
  if (typeof title !== "string" || !title.trim()) return { error: '"title" is required.' };
  if (typeof description !== "string") return { error: '"description" is required.' };
  if (typeof target !== "string" || !target.trim()) return { error: '"target" is required.' };
  if (typeof value !== "string" || !value.trim()) return { error: '"value" is required.' };
  if (parameter !== undefined && typeof parameter !== "string") return { error: '"parameter" must be a string.' };
  if (impact !== undefined && typeof impact !== "string") return { error: '"impact" must be a string.' };
  if (reproductionSteps !== undefined && typeof reproductionSteps !== "string") {
    return { error: '"reproductionSteps" must be a string.' };
  }
  if (evidence !== undefined && typeof evidence !== "string") return { error: '"evidence" must be a string.' };
  if (confidence !== undefined && typeof confidence !== "number") return { error: '"confidence" must be a number.' };
  if (tags !== undefined && !(Array.isArray(tags) && tags.every((t) => typeof t === "string"))) {
    return { error: '"tags" must be an array of strings.' };
  }

  return {
    input: {
      type: type as FindingType,
      severity: severity as FindingSeverity,
      title,
      description,
      target,
      value,
      parameter: parameter as string | undefined,
      impact: impact as string | undefined,
      reproductionSteps: reproductionSteps as string | undefined,
      evidence: evidence as string | undefined,
      confidence: confidence as number | undefined,
      tags: tags as string[] | undefined,
    },
  };
}

/**
 * Runs the create_finding pseudo-tool - parses/validates the agent's JSON payload and records a
 * real Finding via findingsManager.ts#createAgentFinding, same tool-result envelope shape as every
 * other pseudo-tool.
 */
/**
 * The refusal for an agent finding whose evidence no recorded tool output contains. A 7b Web Analyzer
 * recorded findings nothing it ran showed; labelling them "No run" afterwards kept them out of reports
 * but not out of the mission. Quoting real output is the one thing a model can't fake here: the text
 * has to be in what 8Rack recorded (reportEvidence.ts#quotedIn, the same check reports use).
 */
export function ungroundedFindingRefusal(evidence: string | undefined): string {
  return (
    "Not recorded: a finding needs \"evidence\" copied exactly from the output of a tool run in this mission - " +
    "whole lines, character for character. " +
    (evidence?.trim() ? "No tool output in this mission contains the evidence you gave. " : "You gave no evidence. ") +
    "Copy the lines that show it from the output above. If no output you have shows it, don't record it - " +
    "run a tool that would show it first."
  );
}

async function runCreateFinding(missionId: string, agentId: string, args: string[]): Promise<string> {
  const copied = copiedExamplePlaceholder(CREATE_FINDING_TOOL, args);
  if (copied) return copied;
  const parsed = parseCreateFindingArgs(args);
  if ("error" in parsed) {
    return JSON.stringify({ tool: CREATE_FINDING_TOOL, status: "failed", success: false, message: parsed.error });
  }
  const evidence = parsed.input.evidence;
  const backing = evidence
    ? executionContaining(evidence, listExecutions(missionId).filter((e) => e.status === "completed"))
    : undefined;
  if (!backing) {
    return JSON.stringify({ tool: CREATE_FINDING_TOOL, status: "failed", success: false, message: ungroundedFindingRefusal(evidence) });
  }

  try {
    const finding = await createAgentFinding(missionId, agentId, parsed.input, backing.id);
    return pseudoToolResult(CREATE_FINDING_TOOL, `Finding recorded: [${finding.severity}] ${finding.title} (id: ${finding.id})`);
  } catch (err) {
    return JSON.stringify({
      tool: CREATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Failed to create finding",
    });
  }
}

/** Parses/validates the upsert_asset pseudo-tool's single JSON-string argument, mirroring
 * parseCreateFindingArgs's shape/error-reporting convention exactly. */
function parseUpsertAssetArgs(args: string[]): { input: AssetCreateInput } | { error: string } {
  const parsedArg = parseJsonObjectArg(UPSERT_ASSET_TOOL, args[0]);
  if ("error" in parsedArg) return parsedArg;
  const { obj } = parsedArg;

  const { type, value, status, metadata } = obj;

  if (typeof type !== "string" || !VALID_ASSET_TYPES.includes(type as AssetType)) {
    return {
      error:
        `"type" must be one of: ${VALID_ASSET_TYPES.join(", ")}. A path or file on a web server is a url with its full ` +
        "address as the value - and paths a scanner found are already recorded, so they don't need this call.",
    };
  }
  // Models routinely send a port as a bare number - the same unambiguous intent tryParseCandidate accepts.
  const assetValue = typeof value === "number" ? String(value) : value;
  if (typeof assetValue !== "string" || !assetValue.trim()) return { error: '"value" is required.' };
  if (status !== undefined && !VALID_ASSET_STATUSES.includes(status as Asset["status"])) {
    return { error: `"status" must be one of: ${VALID_ASSET_STATUSES.join(", ")}.` };
  }
  if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) {
    return { error: '"metadata" must be an object.' };
  }

  return {
    input: {
      type: type as AssetType,
      value: assetValue,
      status: status as Asset["status"] | undefined,
      metadata: metadata as Record<string, unknown> | undefined,
    },
  };
}

/**
 * Runs the upsert_asset pseudo-tool - parses/validates the agent's JSON payload and records a real
 * Asset via assetManager.ts#upsertAsset, same tool-result envelope shape as every other pseudo-tool.
 */
async function runUpsertAsset(missionId: string, agentId: string, args: string[]): Promise<string> {
  const copied = copiedExamplePlaceholder(UPSERT_ASSET_TOOL, args);
  if (copied) return copied;
  const parsed = parseUpsertAssetArgs(args);
  if ("error" in parsed) {
    return JSON.stringify({ tool: UPSERT_ASSET_TOOL, status: "failed", success: false, message: parsed.error });
  }

  try {
    const asset = await upsertAsset(missionId, { ...parsed.input, discoveredBy: agentId, source: "agent" });
    return pseudoToolResult(UPSERT_ASSET_TOOL, `Asset recorded: [${asset.type}] ${asset.value} (id: ${asset.id})`);
  } catch (err) {
    return JSON.stringify({
      tool: UPSERT_ASSET_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Failed to upsert asset",
    });
  }
}

const VALID_VALIDATION_VERDICTS = ["confirmed", "false_positive", "duplicate"] as const;
type ValidationVerdict = (typeof VALID_VALIDATION_VERDICTS)[number];

interface ValidateFindingInput {
  findingId: string;
  verdict: ValidationVerdict;
  severity?: FindingSeverity;
  notes: string;
  /** The earlier finding this one repeats - required for a "duplicate" verdict. */
  duplicateOf?: string;
}

const FINDING_ID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The finding a "duplicate" verdict repeats, or undefined when it names none that qualifies. `duplicateOf`
 * when given; otherwise the one other finding id the notes name. A 7b validator told which finding was
 * already confirmed at the same place wrote "a duplicate of 'Exposed .env file' (id: ...)" in its notes 5
 * of 5 times and left duplicateOf out - and, refused for that, switched to an invented false_positive.
 * Taking the id from the notes stays grounded: it still has to be another finding in this mission, and
 * notes naming two candidates are refused rather than guessed between.
 */
export function resolveDuplicateOf(
  findingId: string,
  duplicateOf: string | undefined,
  notes: string,
  isOtherMissionFinding: (id: string) => boolean,
): string | undefined {
  if (duplicateOf !== undefined) return isOtherMissionFinding(duplicateOf) ? duplicateOf : undefined;
  const named = [...new Set((notes.match(FINDING_ID_PATTERN) ?? []).map((id) => id.toLowerCase()))].filter(
    (id) => id !== findingId.toLowerCase() && isOtherMissionFinding(id),
  );
  return named.length === 1 ? named[0] : undefined;
}

/** The refusal for a "duplicate" verdict resolveDuplicateOf found nothing for. */
export function duplicateRefusal(duplicateOf: string | undefined): string {
  return duplicateOf !== undefined
    ? `Not recorded: "duplicateOf" must be the id of another finding in this mission, and "${duplicateOf}" isn't. ` +
        'Check the id with query_findings and send the verdict again; if no earlier finding is the same issue, judge this one on its own.'
    : 'Not recorded: a "duplicate" verdict needs the earlier finding\'s id in "duplicateOf", next to "verdict" in the same ' +
        'object - e.g. {"findingId": "<this finding>", "verdict": "duplicate", "duplicateOf": "<the earlier finding>", "notes": "..."}. ' +
        "Send the same verdict again with it.";
}

/**
 * The refusal for a duplicate of a finding rated below this one, or undefined when the ratings allow it.
 * Naming confirmed findings at the same location in the validator's objective got a 7b model to mark real
 * repeats (10 of 10), but it also called a high "uploaded HTML runs script in /uploads/" a duplicate of the
 * directory listing there in 3 of 10 samples - hiding a real issue behind a lesser one. A real repeat is
 * rated like what it repeats; one rated higher is at least partly something else. Refusing it costs only
 * the milder failure (a true repeat stays confirmed, and a human sees the pair).
 */
export function duplicateSeverityRefusal(
  thisSeverity: FindingSeverity,
  original: Pick<Finding, "title" | "severity">,
): string | undefined {
  if (VALID_SEVERITIES.indexOf(original.severity) >= VALID_SEVERITIES.indexOf(thisSeverity)) return undefined;
  return (
    `Not recorded: "${original.title}" is rated ${original.severity}, lower than this finding's ${thisSeverity}, so this isn't ` +
    "just a repeat of it. If it's a different issue at the same place, judge it on its own from your tool output."
  );
}

/** Why validate_finding would refuse these arguments before looking at any finding, or undefined if it
 * wouldn't - what the compliance harness replays to a model, as a real task would. */
export function validateFindingArgsError(args: string[]): string | undefined {
  const parsed = parseValidateFindingArgs(args);
  return "error" in parsed ? parsed.error : undefined;
}

/** Parses/validates the validate_finding pseudo-tool's single JSON-string argument, mirroring
 * parseCreateFindingArgs/parseUpsertAssetArgs's shape/error-reporting convention exactly. */
function parseValidateFindingArgs(args: string[]): { input: ValidateFindingInput } | { error: string } {
  const parsedArg = parseJsonObjectArg(VALIDATE_FINDING_TOOL, args[0]);
  if ("error" in parsedArg) return parsedArg;
  const { obj } = parsedArg;

  const { findingId, verdict, severity, notes, duplicateOf } = obj;

  if (typeof findingId !== "string" || !findingId.trim()) return { error: '"findingId" is required.' };
  if (typeof verdict !== "string" || !VALID_VALIDATION_VERDICTS.includes(verdict as ValidationVerdict)) {
    return { error: `"verdict" must be one of: ${VALID_VALIDATION_VERDICTS.join(", ")}.` };
  }
  if (severity !== undefined && (typeof severity !== "string" || !VALID_SEVERITIES.includes(severity as FindingSeverity))) {
    return { error: `"severity" must be one of: ${VALID_SEVERITIES.join(", ")}.` };
  }
  if (typeof notes !== "string" || !notes.trim()) return { error: '"notes" is required - explain your reasoning.' };
  if (duplicateOf !== undefined && typeof duplicateOf !== "string") return { error: '"duplicateOf" must be a finding id.' };

  return {
    input: {
      findingId,
      verdict: verdict as ValidationVerdict,
      severity: severity as FindingSeverity | undefined,
      notes,
      ...(verdict === "duplicate" && typeof duplicateOf === "string" && duplicateOf.trim() ? { duplicateOf: duplicateOf.trim() } : {}),
    },
  };
}

/**
 * Runs the validate_finding pseudo-tool - parses/validates the agent's JSON payload, confirms the
 * finding actually belongs to this mission (an agent can't validate a finding it just guessed the id
 * of from another mission), and records the verdict via findingsManager.ts#validateFinding, same
 * tool-result envelope shape as every other pseudo-tool.
 */
async function runValidateFinding(task: OrchestratorTask, args: string[]): Promise<string> {
  const { missionId, agentId } = task;
  if (agentId !== VALIDATOR_AGENT_ID) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: `${VALIDATE_FINDING_TOOL} is only available to the validator - record what you found with ${CREATE_FINDING_TOOL} instead.`,
    });
  }
  const copied = copiedExamplePlaceholder(VALIDATE_FINDING_TOOL, args);
  if (copied) return copied;
  const parsed = parseValidateFindingArgs(args);
  if ("error" in parsed) {
    return JSON.stringify({ tool: VALIDATE_FINDING_TOOL, status: "failed", success: false, message: parsed.error });
  }

  const existing = getFinding(parsed.input.findingId);
  if (!existing || existing.missionId !== missionId) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: `No finding "${parsed.input.findingId}" was found for this mission.`,
    });
  }
  // create_finding stamps the creating agent as `tool` - an agent grading its own claim is exactly
  // the "AI marks its own output confirmed" the validation pipeline exists to prevent, and a
  // prompt-injected agent could otherwise log and confirm a finding in two steps.
  if (existing.source === "agent" && existing.tool === agentId) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: "An agent can't validate a finding it created itself - leave it for the validator or a human.",
    });
  }

  // A 7b validator called an exposed .env "a duplicate of an existing confirmed finding" in 4 of 10
  // samples with no other finding in the mission. A duplicate has to name what it repeats, and that has
  // to be a different finding in this mission.
  let duplicateOf: string | undefined;
  if (parsed.input.verdict === "duplicate") {
    duplicateOf = resolveDuplicateOf(existing.id, parsed.input.duplicateOf, parsed.input.notes, (id) => {
      const other = getFinding(id);
      return !!other && other.missionId === missionId && other.id !== existing.id;
    });
    if (duplicateOf === undefined) {
      return JSON.stringify({ tool: VALIDATE_FINDING_TOOL, status: "failed", success: false, message: duplicateRefusal(parsed.input.duplicateOf) });
    }
    const lower = duplicateSeverityRefusal(parsed.input.severity ?? existing.severity, getFinding(duplicateOf)!);
    if (lower) return JSON.stringify({ tool: VALIDATE_FINDING_TOOL, status: "failed", success: false, message: lower });
  }

  try {
    // The real runs this task completed or was handed (an identical earlier run's recorded output) -
    // what the verdict can rest on. None means the agent judged from the finding's own text alone,
    // which the UI shows as unverified.
    const ranExecutionIds = [...new Set([...task.toolExecutionIds, ...(task.reusedExecutionIds ?? [])])].filter(
      (id) => getExecution(id)?.status === "completed",
    );
    // A confirmation is what puts a finding in front of a program as real, so it has to rest on a run.
    // Small local models confirmed from the finding's own text (a misidentified `ppp?` service, an
    // "Outdated Python" as high); refuse that and say what to do instead. Refuting stays allowed
    // without a run - it only keeps a claim out of the report.
    if (parsed.input.verdict === "confirmed" && ranExecutionIds.length === 0) {
      return JSON.stringify({
        tool: VALIDATE_FINDING_TOOL,
        status: "failed",
        success: false,
        message:
          'Not recorded: "confirmed" needs a completed tool run in this task that reproduces the finding. ' +
          "Request a tool that checks it first, then record your verdict from its output. If you can't " +
          'reproduce it, record "false_positive" or "duplicate" with your reasoning instead.',
      });
    }
    const finding = await validateFinding(
      parsed.input.findingId,
      agentId,
      parsed.input.verdict,
      parsed.input.notes,
      parsed.input.severity,
      ranExecutionIds,
      duplicateOf,
    );
    return pseudoToolResult(VALIDATE_FINDING_TOOL, `Finding ${finding.id} marked "${finding.status}" by ${agentId}`);
  } catch (err) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Failed to validate finding",
    });
  }
}

function formatCveResults(results: Finding[]): string {
  if (results.length === 0) return "(no CVEs found)";
  return results
    .map((f) => {
      const score = f.metadata?.cvssScore;
      return `${f.value} [${f.severity}${typeof score === "number" ? `, CVSS ${score}` : ""}] - ${f.description}`;
    })
    .join("\n");
}

/**
 * Runs the lookup_cves pseudo-tool - unlike runKnowledgeBaseSearch/runFindingsQuery this makes a
 * real network request (see services/cveLookup.ts) and is genuinely async, but is otherwise the
 * same shape/rationale: a tool-result message body the existing generic tool-result UI renders
 * with zero frontend changes. Best-effort links the lookup to an existing technology finding
 * sharing the same product name (case-insensitively) so the resulting CVE findings get a real
 * target instead of "unknown".
 */
async function runLookupCves(missionId: string, args: string[]): Promise<string> {
  const keyword = args[0]?.trim();
  if (!keyword) {
    return JSON.stringify({
      tool: LOOKUP_CVES_TOOL,
      status: "failed",
      success: false,
      message: `${LOOKUP_CVES_TOOL} requires a product name in arguments, e.g. ["nginx"].`,
    });
  }

  const match = getTechnologies(missionId).find((f) => f.title.toLowerCase() === keyword.toLowerCase());
  const target = match?.target ?? "unknown";

  try {
    const results = await lookupCvesByKeyword(missionId, keyword, target);
    return pseudoToolResult(LOOKUP_CVES_TOOL, formatCveResults(results));
  } catch (err) {
    return JSON.stringify({
      tool: LOOKUP_CVES_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "CVE lookup failed",
    });
  }
}

/** Advances a task by exactly one step: one agent call, then either a tool request or a final answer. */
/**
 * Entry point for every top-level advance() call (createTask/resumeTask/provideGuidance/
 * continueTask - not the internal pseudo-tool recursion inside advance() itself, which already
 * has the combined signal from its own outer call). Registers a per-task AbortController that
 * cancelTask can abort independently of callerSignal (the creating request's own disconnect
 * signal), combining the two via AbortSignal.any so either one stops the loop.
 */
async function advanceTask(task: OrchestratorTask, onChunk?: ChunkListener, callerSignal?: AbortSignal): Promise<OrchestratorTask> {
  const controller = new AbortController();
  runningTaskControllers.set(task.id, controller);
  const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
  runStartedAt.set(task.id, Date.now());
  try {
    return await advance(task, onChunk, signal);
  } catch (err) {
    if (err instanceof RequestCancelledError) throw err;
    // Anything advance() didn't anticipate must still settle the task - left at "running" it would
    // read as in progress forever, with nothing driving it.
    task.status = "failed";
    task.error = err instanceof Error ? err.message : "Task step failed";
    touch(task);
    return task;
  } finally {
    task.activeMs = activeTimeMs(task);
    runStartedAt.delete(task.id);
    runningTaskControllers.delete(task.id);
  }
}

/**
 * Local models often answer a successful create_finding/upsert_asset/validate_finding by sending the
 * identical call again, instead of a closing message - left alone that runs to the tool-call cap and
 * fails a work order whose work is already done, re-recording the same thing each time. Re-running
 * these can't produce anything new, so a reply made only of calls already recorded since the last
 * real tool means the agent is finished. Returns the last such call's result to close on, or undefined
 * when this isn't such a repeat. Real tools aren't covered: running one twice can be deliberate, and it
 * stays behind its own confirmation.
 */
function repeatOfRecordedCalls(messages: OrchestratorTask["messages"], requests: ToolRequest[]): string | undefined {
  if (!requests.every((request) => RECORDING_TOOLS.has(request.tool))) return undefined;

  // [..., assistant call, its tool result, ..., assistant call, its tool result, this reply]
  const recorded = new Map<string, string>();
  for (let i = messages.length - 2; i > 0 && messages[i].role === "tool" && messages[i - 1].role === "assistant"; i -= 2) {
    const call = parseToolRequest(messages[i - 1].content);
    if (!call || !RECORDING_TOOLS.has(call.tool)) break;
    try {
      const result = JSON.parse(messages[i].content) as { success?: unknown; stdout?: unknown };
      if (result.success === true && typeof result.stdout === "string") recorded.set(JSON.stringify(call), result.stdout);
    } catch {
      // Not a result this could close on - the call just doesn't count as recorded.
    }
  }

  const results = requests.map((request) => recorded.get(JSON.stringify({ tool: request.tool, arguments: request.arguments })));
  return results.every((result) => result !== undefined) ? results.at(-1) : undefined;
}

/** How many times to let a model resend a recording call that keeps failing before ending the task. */
const MAX_FAILED_RECORDING_REPEATS = 2;

/**
 * The failure to close on when a model is stuck resending a recording call the tool has already refused
 * with the same arguments - it won't get a different answer, and left alone that burns the rest of the
 * tool-call cap and fails an order whose real work is already done. Undefined when it isn't stuck.
 */
function stuckRecordingFailure(messages: OrchestratorTask["messages"], request: ToolRequest): string | undefined {
  if (!RECORDING_TOOLS.has(request.tool)) return undefined;

  const key = JSON.stringify({ tool: request.tool, arguments: request.arguments });
  let failures = 0;
  let lastFailure = "";
  for (let i = 1; i < messages.length; i++) {
    if (messages[i].role !== "tool" || messages[i - 1].role !== "assistant") continue;
    const call = parseToolRequest(messages[i - 1].content);
    if (!call || JSON.stringify(call) !== key) continue;
    try {
      const result = JSON.parse(messages[i].content) as { success?: unknown; message?: unknown };
      if (result.success !== false) continue;
      failures++;
      lastFailure = typeof result.message === "string" ? result.message : "";
    } catch {
      // Not a result this could read - doesn't count as a failure.
    }
  }
  return failures >= MAX_FAILED_RECORDING_REPEATS ? lastFailure : undefined;
}

const REPEATED_REJECTION_MARK = "repeatOfRejected";

function wasRejectedBefore(task: OrchestratorTask, toolId: string, args: string[]): boolean {
  const key = JSON.stringify(args);
  return task.toolExecutionIds.some((id) => {
    const execution = getExecution(id);
    return execution?.status === "rejected" && execution.toolId === toolId && JSON.stringify(execution.arguments) === key;
  });
}

/** Read-only scanners whose recorded output can stand in for running the identical command again.
 * Not bash/python/curl/http_request or the filesystem tools: their output can depend on state that
 * changes between runs, or they can change state themselves. An MCP tool counts when its name on
 * the server is one of these (`tools.nmap` is the server's `nmap`). Not sqlmap or dalfox either: they
 * send attack payloads that can change the target (a stored payload, a write through an injection). */
const REUSABLE_RUN_TOOL_IDS = new Set([
  "nmap", "httpx", "ffuf", "katana", "nuclei", "subfinder", "amass", "whois", "dig", "nslookup",
  // MCP tool server only (mcp-servers/tools/tools_server/catalog.py).
  "nikto", "wpscan", "naabu", "dnsx", "gau", "waybackurls", "whatweb", "wafw00f", "feroxbuster", "gobuster", "arjun", "sslscan",
]);
/** Older than this, a run is stale enough that asking again is reasonable - it goes to a human. */
const REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Validators kept asking for the exact scan recon had just run (in one live run, 4 of 5 re-requested
 * the same `nmap -sV --top-ports 1000`), putting an approval card in front of the human for output
 * that already exists. The newest successful run of the identical command (same tool, same
 * arguments) in this mission, within REUSE_MAX_AGE_MS, is returned instead - nothing runs, so
 * nothing needs approving. Any change to the arguments, such as a narrower port, is a new request.
 *
 * Matched on the catalog id, so a local run and an MCP run of the same scanner, or two servers' runs,
 * never stand in for each other: they scan from different hosts. A local id must be a reusable
 * scanner; an MCP record must carry a reusable scanner's `mcp.toolName`.
 */
export function findReusableRun(missionId: string, toolId: string, args: string[], now = Date.now()): ExecutionRecord | undefined {
  const key = JSON.stringify(args);
  let newest: ExecutionRecord | undefined;
  for (const e of listExecutions(missionId)) {
    if (e.status !== "completed" || !e.result?.success || e.toolId !== toolId) continue;
    if (!REUSABLE_RUN_TOOL_IDS.has(e.mcp ? e.mcp.toolName : e.toolId)) continue;
    if (JSON.stringify(e.arguments) !== key) continue;
    const finished = e.finishedAt ?? e.createdAt;
    if (now - finished > REUSE_MAX_AGE_MS) continue;
    if (!newest || finished > (newest.finishedAt ?? newest.createdAt)) newest = e;
  }
  return newest;
}

function reusedRunMessage(execution: ExecutionRecord, alreadyGiven: boolean): string {
  const ranAt = new Date(execution.finishedAt ?? execution.createdAt).toISOString();
  return JSON.stringify({
    tool: execution.toolId,
    status: execution.status,
    success: execution.result?.success ?? false,
    exitCode: execution.result?.exitCode ?? null,
    reused: true,
    executionId: execution.id,
    ranAt,
    note: alreadyGiven
      ? "You already have this output (see above) - it was not run again. Use it: record your verdict or finish."
      : `This exact command already ran in this mission at ${ranAt}. This is its recorded output - it was not ` +
        "run again and needed no approval. If you need something it doesn't show, ask for a narrower command " +
        "(for nmap, only the port you are checking: -sV -p <port> <host>).",
    stdout: alreadyGiven ? "" : truncateForTranscript(execution.result?.stdout ?? ""),
    stderr: alreadyGiven ? "" : truncateForTranscript(execution.result?.stderr ?? ""),
  });
}

/** Web fetches whose identical repeat within one task gets the earlier output back (findSameTaskFetch).
 * Not reused across a mission like the scanners: a web response can change between requests, and an
 * hour-old page is a different answer. Within one task it was fetched minutes ago and is already in
 * the agent's transcript. */
const SAME_TASK_FETCH_TOOL_IDS = new Set(["http_request", "curl"]);
const SAME_TASK_REPEAT_MARK = "repeatOfFetch";

/** curl arguments that send data or change the method. A repeat of such a request can be meant (a
 * second POST is a second action), so it always goes to a human. */
function sendsDataOrChangesMethod(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(-d|--data|--json|-F|--form|-T|--upload-file)/.test(a)) return true;
    const method = a === "-X" || a === "--request" ? args[i + 1] : /^-X(.+)$/.exec(a)?.[1] ?? /^--request=(.+)$/.exec(a)?.[1];
    if (method !== undefined && !/^(GET|HEAD)$/i.test(method)) return true;
  }
  return false;
}

/**
 * The Web Analyzer asked again for a URL it had already fetched in the same task, and each repeat put a
 * new approval card in front of the human for a page it already had. The newest successful run of the
 * identical read-only request in this task is returned instead.
 */
export function findSameTaskFetch(task: OrchestratorTask, toolId: string, args: string[]): ExecutionRecord | undefined {
  if (!SAME_TASK_FETCH_TOOL_IDS.has(toolId) || sendsDataOrChangesMethod(args)) return undefined;
  const key = JSON.stringify(args);
  for (let i = task.toolExecutionIds.length - 1; i >= 0; i--) {
    const e = getExecution(task.toolExecutionIds[i]);
    if (e?.status === "completed" && e.result?.success && e.toolId === toolId && JSON.stringify(e.arguments) === key) return e;
  }
  return undefined;
}

/** The output once more on the first repeat - the context budget may have shortened the original
 * (contextBudget.ts) - and a bare reminder after that. */
function sameTaskFetchMessage(execution: ExecutionRecord, alreadyRepeated: boolean): string {
  const ranAt = new Date(execution.finishedAt ?? execution.createdAt).toISOString();
  return JSON.stringify({
    tool: execution.toolId,
    status: execution.status,
    success: execution.result?.success ?? false,
    exitCode: execution.result?.exitCode ?? null,
    [SAME_TASK_REPEAT_MARK]: true,
    executionId: execution.id,
    ranAt,
    note: alreadyRepeated
      ? "You already fetched this exactly, in this task - it was not fetched again. Use the output you have: " +
        "record what it shows or finish. For something it doesn't show, request a different URL."
      : `You already fetched this exactly, earlier in this task (at ${ranAt}). This is that output again - it ` +
        "was not fetched again and needed no approval. For something it doesn't show, request a different URL.",
    stdout: alreadyRepeated ? "" : truncateForTranscript(execution.result?.stdout ?? ""),
    stderr: alreadyRepeated ? "" : truncateForTranscript(execution.result?.stderr ?? ""),
  });
}

function stopForTime(task: OrchestratorTask): OrchestratorTask {
  task.status = "max_time_reached";
  task.error = `Stopped after ${Math.round(env.maxOrchestratorTaskTimeMs / 60_000)} minutes of agent time (MAX_ORCHESTRATOR_TASK_TIME_MS).`;
  touch(task);
  return task;
}

/** Every tool-call attempt counts against a cap, valid or not, so a model that keeps requesting
 * malformed/unknown tools can't loop forever without ever incrementing toward the limit. Record-only
 * calls (RECORDING_TOOLS) have their own, higher cap: a recon order on a small target spent 10 of its
 * 20 calls on upsert_asset and stopped after a handful of scans. Everything else - real runs,
 * lookups, malformed calls - shares MAX_ORCHESTRATOR_TOOL_CALLS. */
function spendToolCall(task: OrchestratorTask, tool?: string): boolean {
  const records = task.recordCallCount ?? 0;
  const isRecord = tool !== undefined && RECORDING_TOOLS.has(tool);
  const [used, cap, name, what] = isRecord
    ? [records, env.maxOrchestratorRecordCalls, "MAX_ORCHESTRATOR_RECORD_CALLS", "record calls"]
    : [task.toolCallCount - records, env.maxOrchestratorToolCalls, "MAX_ORCHESTRATOR_TOOL_CALLS", "tool calls"];
  if (used >= cap) {
    task.status = "max_executions_reached";
    task.error = `Stopped after ${cap} ${what} (${name}).`;
    touch(task);
    return false;
  }
  task.toolCallCount++;
  if (isRecord) task.recordCallCount = records + 1;
  return true;
}

async function advance(task: OrchestratorTask, onChunk?: ChunkListener, signal?: AbortSignal): Promise<OrchestratorTask> {
  // Each step starts with the previous one's messages on disk - a pseudo-tool result appended just
  // before this recursion would otherwise wait out the next (possibly minutes-long) generation.
  schedulePersist(task.missionId);
  if (activeTimeMs(task) > env.maxOrchestratorTaskTimeMs) return stopForTime(task);

  const agent = await getAgent(task.agentId);

  let toolRequest: ToolRequest;
  if (task.queuedToolCalls?.length) {
    if (signal?.aborted) {
      task.status = "cancelled";
      touch(task);
      return task;
    }
    // Written out as its own assistant turn so each result in the transcript directly follows the
    // call it answers, the same shape a one-call-per-reply model produces.
    toolRequest = task.queuedToolCalls.shift()!;
    task.messages.push({ role: "assistant", content: JSON.stringify(toolRequest) });
  } else {
    let reply: string;
    // The cap used to be checked only between generations, so one runaway generation could run as
    // long as it liked. The rest of the budget now bounds this call too.
    const timeLeft = AbortSignal.timeout(Math.max(1, env.maxOrchestratorTaskTimeMs - activeTimeMs(task)));
    try {
      reply = await collectAgentReply(
        task.agentId,
        agent,
        task.missionId,
        task.messages,
        task.model,
        onChunk,
        signal ? AbortSignal.any([signal, timeLeft]) : timeLeft,
      );
    } catch (err) {
      if (timeLeft.aborted && !signal?.aborted) return stopForTime(task);
      if (err instanceof RequestCancelledError) {
        task.status = "cancelled";
        touch(task);
        throw err;
      }
      task.status = "failed";
      task.error = err instanceof Error ? err.message : "Agent call failed";
      touch(task);
      return task;
    }

    // A cancel that landed right as the stream finished: nothing threw, but the task is already
    // terminal and must not be overwritten as "completed" below.
    if (signal?.aborted) {
      task.status = "cancelled";
      touch(task);
      return task;
    }

    if (!reply.trim()) {
      task.status = "failed";
      task.error = "The model returned an empty response.";
      touch(task);
      return task;
    }

    task.messages.push({ role: "assistant", content: reply });

    const requests = parseToolRequests(reply);
    if (requests.length === 0) {
      if (claimsToolResult(reply)) {
        if (!spendToolCall(task)) return task;
        task.messages.push({
          role: "tool",
          content: JSON.stringify({
            error: "That was a tool result you wrote yourself - nothing ran. Request a tool to run it, or answer in plain text if you're finished.",
          }),
        });
        return advance(task, onChunk, signal);
      }
      const correction = recordingCorrection(task, reply);
      if (correction !== undefined) {
        // Not a tool call: MAX_RECORDING_CORRECTIONS bounds it, and spending one would clear the work
        // order's "no tool used" mark for a task that still ends up recording nothing.
        task.recordingCorrections = (task.recordingCorrections ?? 0) + 1;
        task.messages.push({ role: "tool", content: JSON.stringify({ error: correction }) });
        return advance(task, onChunk, signal);
      }
      task.status = "completed";
      task.finalResponse = reply;
      touch(task);
      return task;
    }

    const recorded = repeatOfRecordedCalls(task.messages, requests);
    if (recorded !== undefined) {
      task.status = "completed";
      task.finalResponse = recorded;
      touch(task);
      return task;
    }

    toolRequest = requests[0];
    task.queuedToolCalls = requests.slice(1);
  }

  const stuckOn = stuckRecordingFailure(task.messages, toolRequest);
  if (stuckOn !== undefined) {
    task.status = "completed";
    task.finalResponse = `Stopped after repeated failed ${toolRequest.tool} calls: ${stuckOn} Anything recorded before this still stands.`;
    touch(task);
    return task;
  }

  if (!spendToolCall(task, toolRequest.tool)) return task;

  if (toolRequest.tool === SEARCH_KNOWLEDGE_BASE_TOOL) {
    task.messages.push({ role: "tool", content: await runKnowledgeBaseSearch(toolRequest.arguments) });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === QUERY_FINDINGS_TOOL) {
    task.messages.push({ role: "tool", content: runFindingsQuery(task.missionId, toolRequest.arguments) });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === LOOKUP_CVES_TOOL) {
    task.messages.push({ role: "tool", content: await runLookupCves(task.missionId, toolRequest.arguments) });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === CREATE_FINDING_TOOL) {
    task.messages.push({
      role: "tool",
      content: await runCreateFinding(task.missionId, task.agentId, toolRequest.arguments),
    });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === UPSERT_ASSET_TOOL) {
    task.messages.push({
      role: "tool",
      content: await runUpsertAsset(task.missionId, task.agentId, toolRequest.arguments),
    });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === VALIDATE_FINDING_TOOL) {
    task.messages.push({
      role: "tool",
      content: await runValidateFinding(task, toolRequest.arguments),
    });
    return advance(task, onChunk, signal);
  }

  // Enforced here too, not just by omitting the tool from the preamble - a model can still guess
  // or recall a tool id it isn't supposed to have, and the preamble alone is only a suggestion.
  if (agent?.execTools && !agent.execTools.includes(toolRequest.tool)) {
    task.messages.push({
      role: "tool",
      content: JSON.stringify({
        error: `Agent "${task.agentId}" is not permitted to use tool "${toolRequest.tool}"`,
      }),
    });
    task.status = "waiting_guidance";
    touch(task);
    return task;
  }

  // Checked here, right before creating a real execution, rather than trusting the caller-facing
  // functions alone: a cancel that raced this exact tool-call decision (arrived after the reply
  // above but before this point) must not spawn a new pending execution for a task that's already
  // terminal. See the "cancelTask doesn't abort in-flight generation" audit finding.
  if (signal?.aborted) {
    task.status = "cancelled";
    touch(task);
    return task;
  }

  const { arguments: execArguments, stdin } = splitWriteFileContent(toolRequest);

  // Local models often answer a rejection by asking for the very same command again, putting the
  // same approval card back in front of the human each time. An exact repeat of a rejected request
  // is refused here instead; a second refused repeat pauses the task for a note.
  if (wasRejectedBefore(task, toolRequest.tool, execArguments)) {
    const repeats = task.messages.filter((m) => m.role === "tool" && m.content.includes(REPEATED_REJECTION_MARK)).length;
    task.messages.push({
      role: "tool",
      content: JSON.stringify({
        rejected: true,
        [REPEATED_REJECTION_MARK]: true,
        message: "The user already rejected this exact request (same tool and arguments). Don't ask for it again - try a different approach or finish with what you have.",
      }),
    });
    if (repeats >= 1) {
      task.status = "waiting_guidance";
      touch(task);
      return task;
    }
    return advance(task, onChunk, signal);
  }

  const fetched = stdin === undefined ? findSameTaskFetch(task, toolRequest.tool, execArguments) : undefined;
  if (fetched) {
    const alreadyRepeated = task.messages.some(
      (m) => m.role === "tool" && m.content.includes(`"${SAME_TASK_REPEAT_MARK}":true`) && m.content.includes(fetched.id),
    );
    task.messages.push({ role: "tool", content: sameTaskFetchMessage(fetched, alreadyRepeated) });
    touch(task);
    return advance(task, onChunk, signal);
  }

  const earlier = stdin === undefined ? findReusableRun(task.missionId, toolRequest.tool, execArguments) : undefined;
  if (earlier) {
    const alreadyGiven = task.reusedExecutionIds?.includes(earlier.id) ?? false;
    if (!alreadyGiven) task.reusedExecutionIds = [...(task.reusedExecutionIds ?? []), earlier.id];
    task.messages.push({ role: "tool", content: reusedRunMessage(earlier, alreadyGiven) });
    touch(task);
    return advance(task, onChunk, signal);
  }

  let record: ExecutionRecord;
  try {
    record = await requestExecution({
      tool: toolRequest.tool,
      arguments: execArguments,
      missionId: task.missionId,
      agentId: task.agentId,
      stdin,
    });
  } catch (err) {
    // Previously this fed the error straight back and recursed immediately - the agent would
    // silently retry (or give up) with zero human visibility into *why*, e.g. "that tool isn't
    // installed" or "that argument isn't allowed". Pausing here (same as a failed execution below)
    // gives the human a chance to steer it - "try httpx instead" - before another guess gets spent
    // against the tool-call cap.
    task.messages.push({
      role: "tool",
      content: JSON.stringify({ error: err instanceof Error ? err.message : "Tool request was invalid" }),
    });
    task.status = "waiting_guidance";
    touch(task);
    return task;
  }

  // Re-checked here too, not just before the call above: a cancel could have arrived while
  // requestExecution() itself was awaiting (getMission()/persistExecutions() in toolManager.ts) - a
  // narrower version of the same race the pre-call check closes. Without this, the code below would
  // overwrite the "cancelled" status cancelTask() just set, resurrecting the task into
  // waiting_confirmation with a pending execution the user never approved. Nothing has run yet, so
  // reject it - the same terminal state cancelTask itself would have put it in had
  // pendingExecutionId already been set at the time of the cancel.
  if (signal?.aborted) {
    try {
      rejectExecution(record.id);
    } catch {
      // Already handled elsewhere between the check above and here - nothing left to do.
    }
    task.status = "cancelled";
    touch(task);
    return task;
  }

  task.toolExecutionIds.push(record.id);
  task.pendingExecutionId = record.id;
  task.status = "waiting_confirmation";
  touch(task);

  if (getMcpTool(record.toolId)?.requiresApproval === false) return runWithoutAsking(task, record, onChunk, signal);
  return task;
}

/**
 * A tool a human set to run without approval (Tools → MCP servers): confirm it here instead of
 * waiting, then carry on with its result as if it had been approved. The record was still created by
 * requestExecution, so scope, argument and privilege checks ran, and confirmExecution checks scope
 * again. If the run can't start (the concurrency cap, a scope change), the task stays waiting and the
 * record pending, so it reaches a human like any other request.
 */
async function runWithoutAsking(
  task: OrchestratorTask,
  record: ExecutionRecord,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<OrchestratorTask> {
  // A scope check that only warned (the mission couldn't be loaded, or no target and no allowlist) is
  // for a human to read before anything runs.
  if (record.scopeWarning) return task;
  let execution: ExecutionRecord;
  try {
    execution = await confirmExecution(record.id, undefined, undefined, { refuseScopeWarning: true });
  } catch (err) {
    console.warn(`[orchestrator] ${record.toolId} runs without asking, but couldn't start - left for a human:`, err);
    return task;
  }
  await logActivity(task.missionId, "tool_auto_approved", `Ran ${record.toolId} without asking: ${record.resolvedCommand}`, {
    executionId: record.id,
    tool: record.toolId,
  }).catch((err) => console.error("[orchestrator] activity log failed:", err));
  // A cancel that landed while the tool ran has already settled the task.
  if (task.status !== "waiting_confirmation" || task.pendingExecutionId !== record.id) return task;
  if (!applyExecutionResult(task, getExecution(record.id) ?? execution)) return task;
  // Continue inside the same step (this is already under advanceTask), so the time spent counts
  // toward the task's time cap and the tool-call cap check in advance() still applies.
  task.pendingExecutionId = undefined;
  task.status = "running";
  touch(task);
  return advance(task, onChunk, signal);
}

export async function createTask(
  agentId: string,
  objective: string,
  missionId: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
  model?: string,
  /** Called with the task as soon as it exists, before the first generation - this function only
   * resolves once that generation settles, too late for a caller that needs to be able to cancel it. */
  onCreated?: (task: OrchestratorTask) => void,
): Promise<OrchestratorTask> {
  const agent = await getAgent(agentId);
  if (!agent) throw new AgentNotFoundError(agentId);

  const task: OrchestratorTask = {
    id: randomUUID(),
    missionId,
    agentId,
    model,
    objective,
    messages: [{ role: "user", content: objective }],
    status: "running",
    toolExecutionIds: [],
    toolCallCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  tasks.set(task.id, task);
  onCreated?.(task);
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

/**
 * Bounds how much of a single tool result lands in the (unboundedly-resent, persisted-forever)
 * task transcript - a completely different concern from toolExecutor.ts's own
 * DEFAULT_MAX_OUTPUT_BYTES (1MB per stream), which only bounds one execution's own memory/streamed
 * output. Every past tool result gets resent to the model on every subsequent advance() call, and
 * orchestrator-tasks.json persists the whole thing verbatim - a handful of large-output tool calls
 * (nmap, ffuf, a big directory listing) could otherwise make a single task's transcript multiple
 * megabytes. `env.maxOrchestratorToolCalls` already caps how many such results one task can ever
 * accumulate, so bounding *each* one is what actually bounds the total.
 */
const MAX_TRANSCRIPT_FIELD_BYTES = 4000;

/** Truncates on a UTF-8 byte boundary (not just a character count) so a multi-byte character
 * straddling the cut point can't corrupt the output - Buffer's own decoding replaces a partial
 * trailing sequence with U+FFFD rather than throwing, which is an acceptable cosmetic artifact
 * right at a truncation boundary that already says "truncated" a few characters later. */
function truncateForTranscript(text: string, maxBytes = MAX_TRANSCRIPT_FIELD_BYTES): string {
  const buf = Buffer.from(text, "utf-8");
  if (buf.byteLength <= maxBytes) return text;
  return `${buf.subarray(0, maxBytes).toString("utf-8")}\n...[truncated, showing ${maxBytes} of ${buf.byteLength} bytes]`;
}

/** Same bound, shape-aware: an array (the "lines" parser's output - subfinder/httpx/etc, easily
 * thousands of entries) is capped by item count rather than serialized bytes, since a list of short
 * lines needs a very different cap than a blob of text does. A string is truncated the same way as
 * stdout/stderr. Any other JSON-serializable shape (an object, from the "json" parser) falls back
 * to a byte-capped serialized form if it's actually over the limit - changes its shape from object
 * to string on truncation, which is fine since this only ever feeds back into an already-stringified
 * ChatMessage.content, never re-parsed as structured data downstream. */
const MAX_TRANSCRIPT_ARRAY_ITEMS = 200;

function truncateParsedOutputForTranscript(parsedOutput: unknown): unknown {
  if (Array.isArray(parsedOutput)) {
    if (parsedOutput.length <= MAX_TRANSCRIPT_ARRAY_ITEMS) return parsedOutput;
    return [
      ...parsedOutput.slice(0, MAX_TRANSCRIPT_ARRAY_ITEMS),
      `...[truncated, showing ${MAX_TRANSCRIPT_ARRAY_ITEMS} of ${parsedOutput.length} items]`,
    ];
  }
  if (typeof parsedOutput === "string") return truncateForTranscript(parsedOutput);
  if (parsedOutput !== null && typeof parsedOutput === "object") {
    const serialized = JSON.stringify(parsedOutput);
    return Buffer.byteLength(serialized, "utf-8") <= MAX_TRANSCRIPT_FIELD_BYTES
      ? parsedOutput
      : truncateForTranscript(serialized);
  }
  return parsedOutput; // number/boolean/undefined/null - never large
}

/**
 * Call once the pending execution (task.pendingExecutionId) has been confirmed or rejected via
 * the existing POST /api/tools/executions/:id/confirm|reject endpoints. Feeds the outcome back to
 * the agent as a tool-role message and continues the loop.
 */
/**
 * Feeds a settled execution's result into the task's transcript. Returns false when the task should
 * stop here for guidance (a failed or forcibly-cancelled run), true when it should carry on; the
 * caller then clears the pending execution and advances.
 */
function applyExecutionResult(task: OrchestratorTask, execution: ExecutionRecord): boolean {
  const resultMessage: ChatMessage =
    execution.status === "rejected"
      ? { role: "tool", content: JSON.stringify({ rejected: true, message: "The user rejected this tool execution." }) }
      : {
          role: "tool",
          content: JSON.stringify({
            tool: execution.toolId,
            status: execution.status,
            success: execution.result?.success ?? false,
            exitCode: execution.result?.exitCode ?? null,
            stdout: truncateForTranscript(execution.result?.stdout ?? ""),
            stderr: truncateForTranscript(execution.result?.stderr ?? ""),
            timedOut: execution.result?.timedOut ?? false,
            cancelled: execution.result?.cancelled ?? false,
            parsedOutput: truncateParsedOutputForTranscript(execution.result?.parsedOutput),
          }),
        };

  task.messages.push(resultMessage);
  if (execution.status !== "completed") task.queuedToolCalls = undefined;

  // A failed or forcibly-cancelled execution pauses for human guidance instead of letting the
  // agent guess what to do next on its own - see provideGuidance below. A successful run or an
  // explicit reject (already a deliberate human decision, not a failure to react to) both continue
  // automatically exactly as before - no added friction on the common path.
  if (execution.status === "failed" || execution.status === "cancelled") {
    task.status = "waiting_guidance";
    touch(task);
    return false;
  }
  return true;
}

export async function resumeTask(id: string, onChunk?: ChunkListener, signal?: AbortSignal): Promise<OrchestratorTask> {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (task.status !== "waiting_confirmation" || !task.pendingExecutionId) {
    throw new InvalidTaskStateError(`Task "${id}" is not waiting on a tool confirmation (status: ${task.status})`);
  }

  const execution = getExecution(task.pendingExecutionId);
  if (!execution) throw new InvalidTaskStateError(`Pending execution "${task.pendingExecutionId}" is missing`);
  if (execution.status === "pending_confirmation" || execution.status === "running") {
    throw new InvalidTaskStateError(
      `Execution "${execution.id}" hasn't been confirmed or rejected yet (status: ${execution.status}) - ` +
        "call POST /api/tools/executions/:id/confirm or /reject first",
    );
  }

  if (!applyExecutionResult(task, execution)) {
    void persistTasks(task.missionId).catch((err) => console.error("[orchestrator] persist failed:", err));
    return task;
  }

  task.pendingExecutionId = undefined;
  task.status = "running";
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

/**
 * Resumes a task paused at "waiting_guidance" - either a tool request that failed outright (no
 * execution was ever created, see advance()'s requestExecution catch) or a confirmed execution
 * that came back failed/cancelled (see resumeTask above). An optional human note - e.g. "that tool
 * isn't installed, try httpx instead" or "the path doesn't exist, try /var/www" - is appended as a
 * fresh user message before the agent reasons about what to do next; omitting it just lets the
 * agent try again on its own with only what's already in the transcript.
 */
export async function provideGuidance(
  id: string,
  note?: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<OrchestratorTask> {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (task.status !== "waiting_guidance") {
    throw new InvalidTaskStateError(`Task "${id}" is not waiting on guidance (status: ${task.status})`);
  }

  if (note?.trim()) task.messages.push({ role: "user", content: note.trim() });
  task.queuedToolCalls = undefined;
  task.pendingExecutionId = undefined;
  task.status = "running";
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

/**
 * Sends a follow-up message into an already-completed task, continuing the same conversation
 * (full message history, same toolExecutionIds/toolCallCount) instead of starting a fresh task
 * with no memory of what came before. Only valid from "completed" - the other terminal statuses
 * (failed/cancelled/max_executions_reached/max_time_reached) each represent a state the caps or an
 * explicit cancel decided the loop shouldn't continue from, and "waiting_confirmation" already has
 * its own continuation path (resumeTask, above).
 */
export async function continueTask(
  id: string,
  message: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<OrchestratorTask> {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (task.status !== "completed") {
    throw new InvalidTaskStateError(`Task "${id}" can only be continued from "completed" (status: ${task.status})`);
  }

  task.messages.push({ role: "user", content: message });
  task.status = "running";
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

export function cancelTask(id: string): OrchestratorTask {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (!["running", "waiting_confirmation", "waiting_guidance"].includes(task.status)) {
    throw new InvalidTaskStateError(`Task "${id}" has already finished (status: ${task.status})`);
  }
  // Abort a same-task advance() loop that's actually running right now - e.g. this cancel arrived
  // from a different connection than the one that created/resumed the task, or in the window
  // between the agent's generation finishing and that request's own disconnect being observed.
  // Without this, cancelTask only ever flipped the in-memory status below; the still-running loop
  // had no way to find out and could keep going - pushing the assistant message, requesting a new
  // execution, and resurrecting a task the user already cancelled. See advanceTask above.
  runningTaskControllers.get(id)?.abort();
  if (task.pendingExecutionId) {
    // cancelExecution only works on an execution that's actually running (has a registered
    // AbortController) - one still sitting at pending_confirmation (the common case: the task was
    // cancelled before the user ever approved the tool) has no process to abort, so cancelExecution
    // would throw and, uncaught, leave the ExecutionRecord stuck at pending_confirmation forever
    // even though the task itself now shows cancelled. rejectExecution is the correct terminal
    // state for that case - "this tool call never happened" - same as an explicit user rejection.
    const execution = getExecution(task.pendingExecutionId);
    try {
      if (execution?.status === "pending_confirmation") rejectExecution(task.pendingExecutionId);
      else cancelExecution(task.pendingExecutionId);
    } catch {
      // Already finished, rejected, or cancelled elsewhere between the read above and this call -
      // nothing left to do.
    }
  }
  task.status = "cancelled";
  touch(task);
  // Fire-and-forget: cancelTask stays synchronous (its route calls it inline) - see
  // persistTasks/DEVELOPMENT.md for the same tradeoff made in toolManager.ts.
  void persistTasks(task.missionId).catch((err) => console.error("[orchestrator] persist failed:", err));
  return task;
}

export function getTask(id: string): OrchestratorTask | undefined {
  return tasks.get(id);
}

export function listTasks(missionId: string): OrchestratorTask[] {
  return missionTasks(missionId);
}
