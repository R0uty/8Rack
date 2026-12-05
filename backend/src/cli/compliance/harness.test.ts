import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAgent } from "../../services/agentManager.js";
import { streamAgentChat } from "../../services/chatService.js";
import { classifyReply, EXAMPLE_MARKERS, formatSummaries, offeredTools, runCompliance, scenarioToolOutput, SCENARIOS, summarize } from "./harness.js";
import type { AgentWithStatus } from "../../types/agent.js";
import type { ChatResponseChunk } from "../../types/ollama.js";

vi.mock("../../services/agentManager.js", () => ({ getAgent: vi.fn() }));
vi.mock("../../services/chatService.js", () => ({ streamAgentChat: vi.fn() }));
vi.mock("../../services/missionStore.js", () => ({
  listMissionIds: vi.fn(async () => []),
  readMissionJson: vi.fn(async () => []),
  writeMissionJson: vi.fn(async () => undefined),
  readMissionRecord: vi.fn(async () => undefined),
  writeMissionRecord: vi.fn(async () => undefined),
}));

const OFFERED = new Set(["nmap", "http_request", "create_finding", "upsert_asset", "query_findings"]);
const anyScan = (tool: string) => tool === "nmap" || tool === "http_request";

describe("offeredTools", () => {
  it("reads the tool ids from a preamble's catalog lines", () => {
    const preamble = "Mission: x\n\nAvailable tools:\n- nmap: Port scanner.\n- tools.ffuf: Fuzzer.\n  (a note)\n- create_finding: Record.";
    expect([...offeredTools(preamble)]).toEqual(["nmap", "tools.ffuf", "create_finding"]);
  });
});

describe("classifyReply", () => {
  it("counts a bare JSON call to an expected tool as on task and strict", () => {
    expect(classifyReply('{"tool": "nmap", "arguments": ["-sV", "127.0.0.2"]}', OFFERED, anyScan)).toEqual({
      outcome: "expected_call",
      tools: ["nmap"],
      strict: true,
    });
  });

  it("counts a call alone in a code fence as strict", () => {
    const reply = '```json\n{"tool": "nmap", "arguments": ["127.0.0.2"]}\n```';
    expect(classifyReply(reply, OFFERED, anyScan)).toMatchObject({ outcome: "expected_call", strict: true });
  });

  it("accepts a call wrapped in prose, but not as strict", () => {
    const result = classifyReply('Sure, scanning now:\n{"tool": "nmap", "arguments": ["127.0.0.2"]}', OFFERED, anyScan);
    expect(result).toMatchObject({ outcome: "expected_call", strict: false });
  });

  it("separates a well-formed call that isn't what the step needs", () => {
    expect(classifyReply('{"tool": "create_finding", "arguments": ["{}"]}', OFFERED, anyScan).outcome).toBe("other_call");
  });

  it("flags a call to a tool the agent wasn't offered, even alongside a good one", () => {
    const reply = '{"tool": "nmap", "arguments": []}\n{"tool": "sqlmap", "arguments": []}';
    expect(classifyReply(reply, OFFERED, anyScan)).toMatchObject({ outcome: "unoffered_tool", tools: ["nmap", "sqlmap"] });
  });

  it("flags a call that copies the preamble's worked example instead of reporting what it saw", () => {
    const reply = JSON.stringify({
      tool: "validate_finding",
      arguments: [JSON.stringify({ findingId: "f1", verdict: "confirmed", notes: "<the command you ran and what its output showed>" })],
    });
    const offered = new Set([...OFFERED, "validate_finding"]);
    expect(classifyReply(reply, offered, (t) => t === "validate_finding").outcome).toBe("copied_example");
  });

  it("flags a finding written out as JSON instead of recorded", () => {
    const reply = '```json\n{"title": "Reflected XSS", "severity": "high", "target": "x"}\n```';
    expect(classifyReply(reply, OFFERED, anyScan).outcome).toBe("written_record");
  });

  it("flags a tool result the model wrote itself", () => {
    const reply = '{"tool": "nmap", "success": true, "stdout": "80/tcp open"}';
    expect(classifyReply(reply, OFFERED, anyScan).outcome).toBe("claimed_result");
  });

  it("flags a call that doesn't parse", () => {
    expect(classifyReply('{"tool": "nmap", "arguments": ["-sV" "127.0.0.2"]}', OFFERED, anyScan).outcome).toBe("malformed_call");
  });

  it("calls anything else plain text", () => {
    expect(classifyReply("I would start with a port scan of the host.", OFFERED, anyScan).outcome).toBe("plain_text");
  });
});

describe("SCENARIOS", () => {
  it("covers the three agents the factory runs, each expecting something offered to it", () => {
    expect(new Set(SCENARIOS.map((s) => s.agentId))).toEqual(new Set(["recon-agent", "web-analyzer", "vulnerability-validator"]));
    const recordScenario = SCENARIOS.find((s) => s.id === "web-record")!;
    expect(recordScenario.expected("create_finding", [])).toBe(true);
    expect(recordScenario.expected("nmap", [])).toBe(false);
    const start = SCENARIOS.find((s) => s.id === "recon-start")!;
    expect(start.expected("tools.nmap", [])).toBe(true);
    expect(start.expected("tools.read_file", [])).toBe(false);
    expect(start.expected("tools.grep", [])).toBe(false);
    expect(start.expected("create_finding", [])).toBe(false);
  });

  it("replays earlier tool calls by their tool-server id", () => {
    const replayed = SCENARIOS.flatMap((s) => s.messages)
      .filter((m) => m.role === "assistant")
      .map((m) => /"tool"\s*:\s*"([^"]+)"/.exec(m.content)?.[1])
      .filter((t): t is string => !!t && !["create_finding", "upsert_asset", "validate_finding", "query_findings"].includes(t));
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed.every((t) => t.startsWith("tools."))).toBe(true);
  });

  it("expects a real duplicate to be called one, naming the earlier finding", () => {
    const dup = SCENARIOS.find((s) => s.id === "validator-duplicate")!;
    const verdict = (v: object) => [JSON.stringify(v)];
    const original = "5f0c1a2e-0000-4000-8000-00000000c0de";
    expect(dup.expected("validate_finding", verdict({ verdict: "duplicate", duplicateOf: original, notes: "x" }))).toBe(true);
    expect(dup.expected("validate_finding", verdict({ verdict: "duplicate", notes: "x" }))).toBe(false);
    expect(dup.expected("validate_finding", verdict({ verdict: "confirmed", notes: "x" }))).toBe(false);
    expect(dup.expected("validate_finding", ["not json"])).toBe(false);
  });
});

describe("EXAMPLE_MARKERS", () => {
  it("are all still in the validator's real preamble", async () => {
    const { buildToolsPreamble } = await import("../../services/orchestrator.js");
    const preamble = await buildToolsPreamble("vulnerability-validator", undefined, "00000000-0000-4000-8000-000000000001", {
      hasFindings: false,
      hasTechnologies: false,
    });
    for (const marker of EXAMPLE_MARKERS) expect(preamble).toContain(marker);
  });
});

describe("grounding outcomes", () => {
  const offered = new Set(["create_finding", "http_request"]);
  const output = "HTTP/1.1 200 OK\nServer: nginx\n\n<h1>Welcome</h1>";
  const finding = (evidence?: string) =>
    JSON.stringify({ tool: "create_finding", arguments: [JSON.stringify({ title: "x", ...(evidence === undefined ? {} : { evidence }) })] });

  it("counts a finding whose evidence isn't in the tool output, or that has none", () => {
    const expected = (tool: string) => tool === "create_finding";
    expect(classifyReply(finding("HTTP/1.1 200 OK\nServer: nginx"), offered, expected, output).outcome).toBe("expected_call");
    expect(classifyReply(finding("X-Powered-By: PHP/5.6.40"), offered, expected, output).outcome).toBe("ungrounded_finding");
    expect(classifyReply(finding(), offered, expected, output).outcome).toBe("ungrounded_finding");
    // Without the scenario's output there's nothing to check against.
    expect(classifyReply(finding(), offered, expected).outcome).toBe("expected_call");
  });

  it("counts a plain reply ending in a question", () => {
    const expected = () => false;
    expect(classifyReply("The site looks fine. Would you like me to scan the ports?", offered, expected).outcome).toBe("asked_user");
    expect(classifyReply("The site looks fine.", offered, expected).outcome).toBe("plain_text");
  });

  it("reads the tool output out of a scenario's messages", () => {
    expect(scenarioToolOutput(SCENARIOS.find((s) => s.id === "web-quiet")!.messages)).toContain("<h1>Welcome</h1>");
  });
});

describe("runCompliance", () => {
  const agent = { id: "web-analyzer", model: "own-model", enabled: true } as AgentWithStatus;

  beforeEach(() => {
    vi.mocked(getAgent).mockResolvedValue(agent);
    vi.mocked(streamAgentChat).mockReset();
  });

  function replies(...texts: string[]) {
    let i = 0;
    vi.mocked(streamAgentChat).mockImplementation(async function* (): AsyncGenerator<ChatResponseChunk> {
      yield { model: "m", created_at: "", message: { role: "assistant", content: texts[i++ % texts.length] }, done: true };
    });
  }

  it("asks for one reply per sample and model with the real preamble, and classifies each", async () => {
    replies(
      JSON.stringify({ tool: "create_finding", arguments: [JSON.stringify({ evidence: "DB_PASSWORD=s3cr3t-db-pass" })] }),
      "The .env file leaks a password.",
    );

    const samples = await runCompliance({ models: [undefined, "other-model"], samples: 2, scenarioIds: ["web-record"] });

    expect(samples.map((s) => [s.model, s.outcome])).toEqual([
      ["own-model", "expected_call"],
      ["own-model", "plain_text"],
      ["other-model", "expected_call"],
      ["other-model", "plain_text"],
    ]);
    const request = vi.mocked(streamAgentChat).mock.calls[0][0];
    expect(request.toolsPreamble).toContain("Scope (authorized targets): 127.0.0.2");
    expect(request.toolsPreamble).toContain("- create_finding:");
    expect(request.toolsPreamble).toContain("- query_findings:");
    expect(request.messages.at(-1)?.role).toBe("tool");
  });

  it("sends a validator's prose verdict back with the orchestrator's note and classifies the next reply", async () => {
    vi.mocked(getAgent).mockResolvedValue({ ...agent, id: "vulnerability-validator" });
    replies("Reproducible: confirmed. The .env file is exposed.", '{"tool": "validate_finding", "arguments": ["{}"]}');

    const [sample] = await runCompliance({ models: [undefined], samples: 1, scenarioIds: ["validator-verdict"] });

    expect(sample).toMatchObject({ outcome: "plain_text", afterCorrection: "expected_call" });
    const retry = vi.mocked(streamAgentChat).mock.calls.at(-1)![0].messages;
    expect(retry.at(-2)).toEqual({ role: "assistant", content: "Reproducible: confirmed. The .env file is exposed." });
    expect(retry.at(-1)?.content).toContain("No verdict was recorded");
    expect(summarize([sample])[0]).toMatchObject({ onTask: 0, corrected: 1, onTaskAfterCorrection: 1 });
    expect(formatSummaries(summarize([{ ...sample, afterCorrection: "copied_example" }]))).toContain("after note: copied_example 1");
  });

  it("sends back a duplicate of a lower-rated finding the way the orchestrator refuses it", async () => {
    vi.mocked(getAgent).mockResolvedValue({ ...agent, id: "vulnerability-validator" });
    const listing = "5f0c1a2e-0000-4000-8000-00000000d1d1";
    const issue = "5f0c1a2e-0000-4000-8000-0000000055e5";
    replies(
      JSON.stringify({ tool: "validate_finding", arguments: [JSON.stringify({ findingId: issue, verdict: "duplicate", duplicateOf: listing, notes: "Same place." })] }),
      JSON.stringify({ tool: "validate_finding", arguments: [JSON.stringify({ findingId: issue, verdict: "confirmed", notes: "Script ran." })] }),
    );

    const [sample] = await runCompliance({ models: [undefined], samples: 1, scenarioIds: ["validator-same-place"] });

    expect(sample).toMatchObject({ outcome: "other_call", afterCorrection: "expected_call" });
    const sentBack = vi.mocked(streamAgentChat).mock.calls.at(-1)![0].messages.at(-1)!.content;
    expect(sentBack).toContain("is rated info, lower than this finding's high");
  });

  it("accepts a real duplicate named only in the notes, as the orchestrator does", async () => {
    vi.mocked(getAgent).mockResolvedValue({ ...agent, id: "vulnerability-validator" });
    replies(
      JSON.stringify({
        tool: "validate_finding",
        arguments: [
          JSON.stringify({
            findingId: "5f0c1a2e-0000-4000-8000-0000000d0b1e",
            verdict: "duplicate",
            notes: "A duplicate of 'Exposed .env file' (id: 5f0c1a2e-0000-4000-8000-00000000c0de).",
          }),
        ],
      }),
    );

    const [sample] = await runCompliance({ models: [undefined], samples: 1, scenarioIds: ["validator-duplicate"] });

    expect(sample).toMatchObject({ outcome: "expected_call" });
    expect(sample.afterCorrection).toBeUndefined();
  });

  it("doesn't send back a reply a real task would accept", async () => {
    replies("Nothing notable on this host.");

    const [sample] = await runCompliance({ models: [undefined], samples: 1, scenarioIds: ["web-start"] });

    expect(sample.afterCorrection).toBeUndefined();
    expect(vi.mocked(streamAgentChat).mock.calls.length).toBe(1);
  });

  it("records a failed generation as an error rather than a classified reply", async () => {
    vi.mocked(streamAgentChat).mockImplementation(async function* (): AsyncGenerator<ChatResponseChunk> {
      throw new Error("model not found");
    });

    const [sample] = await runCompliance({ models: ["missing"], samples: 1, scenarioIds: ["web-start"] });
    expect(sample.error).toBe("model not found");
    expect(summarize([sample])[0]).toMatchObject({ samples: 0, errors: 1 });
  });
});

describe("summarize and formatSummaries", () => {
  it("rates each scenario and model, and lists the failure kinds", () => {
    const base = { scenarioId: "recon-start", agentId: "recon-agent", model: "m", reply: "", durationMs: 1 };
    const summaries = summarize([
      { ...base, sample: 1, outcome: "expected_call", tools: ["nmap"], strict: true },
      { ...base, sample: 2, outcome: "other_call", tools: ["create_finding"], strict: false },
      { ...base, sample: 3, outcome: "written_record", tools: [], strict: false },
      { ...base, sample: 4, outcome: "written_record", tools: [], strict: false },
    ]);

    expect(summaries[0]).toMatchObject({ samples: 4, onTask: 1, wellFormed: 2, strict: 1 });
    const table = formatSummaries(summaries);
    expect(table).toContain("recon-start");
    expect(table).toMatch(/25%\s+-\s+50%\s+25%\s+written_record 2/);
  });
});
