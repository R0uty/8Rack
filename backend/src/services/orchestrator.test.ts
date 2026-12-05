import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgent } from "./agentManager.js";
import { streamAgentChat } from "./chatService.js";
import {
  cancelExecution,
  confirmExecution,
  getExecution,
  listExecutions,
  rejectExecution,
  requestExecution,
} from "./toolManager.js";
import { env } from "../config/env.js";
import {
  AgentNotFoundError,
  InvalidTaskStateError,
  RequestCancelledError,
  TaskNotFoundError,
} from "./errors.js";
import {
  cancelTask,
  continueTask,
  createTask,
  EXAMPLE_PLACEHOLDERS,
  findReusableRun,
  findSameTaskFetch,
  getTask,
  listTasks,
  parseToolRequest,
  parseToolRequests,
  provideGuidance,
  resumeTask,
  loadTasksFromDisk,
  rejectPendingRequests,
} from "./orchestrator.js";
import { getStatus as getRagStatus, search as searchKnowledgeBase } from "./knowledgeBase.js";
import { createFinding, getMissionFindings } from "./findingsManager.js";
import { listAssets } from "./assetManager.js";
import { queryNvd } from "./cveLookup.js";
import { getMcpTool, listMcpTools } from "./mcpClient.js";
import { logActivity } from "./activityLog.js";
import { getMission, onMissionDeleted } from "./missionManager.js";
import { listMissionIds, readMissionJson, writeMissionJson } from "./missionStore.js";
import type { AgentWithStatus } from "../types/agent.js";
import type { ChatResponseChunk } from "../types/ollama.js";
import type { ExecutionRecord } from "../types/execution.js";
import type { OrchestratorTask } from "./orchestrator.js";
import type { RagIndexStatus } from "../types/rag.js";

vi.mock("./agentManager.js", () => ({ getAgent: vi.fn() }));
vi.mock("./chatService.js", () => ({ streamAgentChat: vi.fn() }));
vi.mock("./toolManager.js", () => ({
  requestExecution: vi.fn(),
  getExecution: vi.fn(),
  listExecutions: vi.fn(() => []),
  cancelExecution: vi.fn(),
  confirmExecution: vi.fn(),
  rejectExecution: vi.fn(),
}));
vi.mock("./activityLog.js", () => ({ logActivity: vi.fn(async () => undefined) }));
vi.mock("./missionStore.js", () => ({
  listMissionIds: vi.fn(async () => []),
  readMissionJson: vi.fn(async () => []),
  writeMissionJson: vi.fn(async () => undefined),
}));
vi.mock("./missionManager.js", () => ({ getMission: vi.fn(async () => undefined), onMissionDeleted: vi.fn() }));
vi.mock("./knowledgeBase.js", () => ({ getStatus: vi.fn(), search: vi.fn() }));
vi.mock("./cveLookup.js", () => ({ queryNvd: vi.fn() }));
vi.mock("./mcpClient.js", () => ({ listMcpTools: vi.fn(() => []), getMcpTool: vi.fn(() => undefined) }));

const mockOnMissionDeleted = vi.mocked(onMissionDeleted);
/** Captured once, synchronously, right here at module load - every module in this test's import
 * graph that calls onMissionDeleted(...) at its own top level (orchestrator.ts's own handler, plus
 * findingsManager.ts's transitively) registered by now, in whatever order ESM evaluated their
 * imports. Must be captured before any test runs: the file's own `beforeEach(() =>
 * vi.clearAllMocks())` below wipes mockOnMissionDeleted.mock.calls before every test, and these
 * registrations only ever happen once, at import time - reading the array lazily inside
 * purgeMission would see it empty by the time any test body actually calls it. */
const registeredPurgeHandlers = mockOnMissionDeleted.mock.calls.map(([handler]) => handler);
/** Replicates exactly what the real (mocked-away) missionManager.ts#deleteMission does: call every
 * registered handler for the given id. */
function purgeMission(missionId: string) {
  for (const handler of registeredPurgeHandlers) handler(missionId);
}

const mockGetAgent = vi.mocked(getAgent);
const mockStreamAgentChat = vi.mocked(streamAgentChat);
const mockRequestExecution = vi.mocked(requestExecution);
const mockGetExecution = vi.mocked(getExecution);
const mockListExecutions = vi.mocked(listExecutions);
const mockCancelExecution = vi.mocked(cancelExecution);
const mockRejectExecution = vi.mocked(rejectExecution);
const mockGetRagStatus = vi.mocked(getRagStatus);
const mockSearchKnowledgeBase = vi.mocked(searchKnowledgeBase);
const mockGetMission = vi.mocked(getMission);
const mockQueryNvd = vi.mocked(queryNvd);
const mockListMcpTools = vi.mocked(listMcpTools);
const mockGetMcpTool = vi.mocked(getMcpTool);
const mockConfirmExecution = vi.mocked(confirmExecution);
const mockLogActivity = vi.mocked(logActivity);

const fixtureAgent: AgentWithStatus = {
  id: "test-agent",
  name: "Test Agent",
  description: "",
  model: "test-model",
  systemPrompt: "You are a test agent.",
  temperature: 0.5,
  topP: 0.9,
  maxTokens: 0,
  icon: "",
  color: "",
  enabled: true,
  status: "online",
};

/** Builds a mock streamAgentChat implementation that yields a single assistant chunk per call,
 * cycling through `replies` in order (last reply repeats if the generator is called more times). */
function repliesGenerator(replies: string[]) {
  let call = 0;
  return async function* (): AsyncGenerator<ChatResponseChunk> {
    const content = replies[Math.min(call, replies.length - 1)];
    call++;
    yield { model: "test-model", created_at: "", message: { role: "assistant", content }, done: true };
  };
}

function fixtureExecution(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    id: randomUUID(),
    missionId: "proj-1",
    toolId: "bash",
    arguments: ["-c", "echo hi"],
    resolvedCommand: "bash -c 'echo hi'",
    cwd: "/tmp",
    status: "completed",
    createdAt: Date.now(),
    result: {
      stdout: "hi\n",
      stderr: "",
      exitCode: 0,
      executionTimeMs: 5,
      success: true,
      timedOut: false,
      cancelled: false,
      truncated: false,
    },
    ...overrides,
  };
}

const emptyRagStatus: RagIndexStatus = {
  indexedAt: null,
  fileCount: 0,
  chunkCount: 0,
  embeddingModel: "test-embed-model",
  workspaceRoot: "/workspace",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAgent.mockResolvedValue(fixtureAgent);
  // buildToolsPreamble() calls getRagStatus() on every agent call - default to "not indexed" so
  // existing (non-RAG) tests aren't affected; RAG-specific tests below override this themselves.
  mockGetRagStatus.mockReturnValue(emptyRagStatus);
  // clearAllMocks() doesn't undo a mockReturnValue set by an earlier test, so re-pin the default
  // here too - the allowlist-filtering tests below override this per-test.
});

afterEach(() => {
  vi.useRealTimers();
});

describe("parseToolRequest", () => {
  it("parses a strict JSON tool request", () => {
    expect(parseToolRequest('{"tool": "bash", "arguments": ["-c", "ls"]}')).toEqual({
      tool: "bash",
      arguments: ["-c", "ls"],
    });
  });

  it("parses a fenced ```json block", () => {
    expect(parseToolRequest('```json\n{"tool": "dig", "arguments": ["example.com"]}\n```')).toEqual({
      tool: "dig",
      arguments: ["example.com"],
    });
  });

  it("extracts JSON surrounded by prose", () => {
    expect(
      parseToolRequest('Sure, here you go: {"tool": "whois", "arguments": ["example.com"]} - let me know!'),
    ).toEqual({ tool: "whois", arguments: ["example.com"] });
  });

  it("returns undefined for plain text", () => {
    expect(parseToolRequest("The answer is 42.")).toBeUndefined();
  });

  it("returns undefined for JSON that isn't a tool-request shape", () => {
    expect(parseToolRequest('{"foo": "bar"}')).toBeUndefined();
  });
});

describe("createTask", () => {
  it("throws AgentNotFoundError for an unknown agent", async () => {
    mockGetAgent.mockResolvedValue(undefined);
    await expect(createTask("nope", "objective", "proj-1")).rejects.toThrow(AgentNotFoundError);
  });

  it("completes immediately on a plain-text reply", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["The answer is 42."]));

    const task = await createTask("test-agent", "What is the answer?", "proj-1");

    expect(task.status).toBe("completed");
    expect(task.finalResponse).toBe("The answer is 42.");
    expect(mockRequestExecution).not.toHaveBeenCalled();
  });

  it("passes a model override through to every streamAgentChat call and stores it on the task", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["hi"]));

    const task = await createTask("test-agent", "objective", "proj-1", undefined, undefined, "override-model");

    expect(task.model).toBe("override-model");
    // Second arg is always a real per-task AbortSignal now (advanceTask creates one even when the
    // caller doesn't pass one, so cancelTask can always reach an in-flight generation) - not the
    // literal `undefined` a caller-omitted signal used to pass straight through as.
    expect(mockStreamAgentChat).toHaveBeenCalledWith(
      expect.objectContaining({ model: "override-model" }),
      expect.any(AbortSignal),
    );
  });

  it("omits model (falls back to the agent's own) when no override is given", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["hi"]));

    const task = await createTask("test-agent", "objective", "proj-1");

    expect(task.model).toBeUndefined();
    expect(mockStreamAgentChat).toHaveBeenCalledWith(
      expect.objectContaining({ model: undefined }),
      expect.any(AbortSignal),
    );
  });

  it("requests the tool and lands on waiting_confirmation for a valid tool request", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": ["-c", "ls"]}']));
    const record = fixtureExecution({ missionId: "proj-1" });
    mockRequestExecution.mockResolvedValue(record);

    const task = await createTask("test-agent", "List files", "proj-1");

    expect(mockRequestExecution).toHaveBeenCalledWith({
      tool: "bash",
      arguments: ["-c", "ls"],
      missionId: "proj-1",
      agentId: "test-agent",
    });
    expect(task.status).toBe("waiting_confirmation");
    expect(task.pendingExecutionId).toBe(record.id);
    expect(task.toolExecutionIds).toContain(record.id);
    expect(task.toolCallCount).toBe(1);
  });

  it("splits a write_file request's second argument into stdin instead of a literal argv element", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "write_file", "arguments": ["notes.txt", "line one\\nline two"]}']),
    );
    mockRequestExecution.mockResolvedValue(fixtureExecution({ toolId: "write_file" }));

    await createTask("test-agent", "Save these notes", "proj-1");

    expect(mockRequestExecution).toHaveBeenCalledWith({
      tool: "write_file",
      arguments: ["notes.txt"],
      missionId: "proj-1",
      agentId: "test-agent",
      stdin: "line one\nline two",
    });
  });

  it("passes undefined stdin for a write_file request with no content argument", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "write_file", "arguments": ["notes.txt"]}']));
    mockRequestExecution.mockResolvedValue(fixtureExecution({ toolId: "write_file" }));

    await createTask("test-agent", "Create an empty file", "proj-1");

    expect(mockRequestExecution).toHaveBeenCalledWith({
      tool: "write_file",
      arguments: ["notes.txt"],
      missionId: "proj-1",
      agentId: "test-agent",
      stdin: undefined,
    });
  });

  it("does not split a non-write_file tool's arguments into stdin", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": ["-c", "ls"]}']));
    mockRequestExecution.mockResolvedValue(fixtureExecution());

    await createTask("test-agent", "List files", "proj-1");

    const [[call]] = mockRequestExecution.mock.calls;
    expect(call.arguments).toEqual(["-c", "ls"]);
    expect(call.stdin).toBeUndefined();
  });

  it("pauses at waiting_guidance (not an automatic retry) when the tool request is invalid", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}']));
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));

    const task = await createTask("test-agent", "objective", "proj-1");

    // Used to recurse and retry automatically with zero human visibility - now it stops and waits,
    // so streamAgentChat is called exactly once, not twice.
    expect(task.status).toBe("waiting_guidance");
    expect(task.toolCallCount).toBe(1);
    expect(task.pendingExecutionId).toBeUndefined();
    expect(task.messages.some((m) => m.role === "tool" && m.content.includes("Unknown tool"))).toBe(true);
    expect(mockStreamAgentChat).toHaveBeenCalledTimes(1);
  });

  const mcpTool = (id: string, enabled: boolean, requiresApproval = true) => {
    const [serverId, toolName] = id.split(".");
    return { id, serverId, toolName, description: `${toolName} on the scanning host.`, enabled, requiresApproval };
  };

  it("tells the agent write_file takes [path, content]", async () => {
    mockListMcpTools.mockReturnValueOnce([mcpTool("tools.write_file", true)]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain('{"tool": "tools.write_file", "arguments": ["<path>", "<content>"]}');
  });

  it("doesn't tell the agent a tool that runs without asking needs approval", async () => {
    mockListMcpTools.mockReturnValueOnce([mcpTool("tools.dig", true, false)]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("- tools.dig: dig on the scanning host. Runs on a scanning host;");
    expect(request.toolsPreamble).not.toContain("needs human approval");
  });

  it("lists enabled MCP tools by their <server>.<tool> id, and leaves disabled ones out", async () => {
    mockListMcpTools.mockReturnValueOnce([mcpTool("tools.nmap", true), mcpTool("tools.nuclei", false)]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("- tools.nmap: nmap on the scanning host.");
    expect(request.toolsPreamble).toContain("needs human approval");
    expect(request.toolsPreamble).not.toContain("tools.nuclei");
  });

  it("leaves out an MCP tool the scanning host says isn't installed", async () => {
    mockListMcpTools.mockReturnValueOnce([
      { ...mcpTool("tools.nmap", true), installed: true },
      { ...mcpTool("tools.nikto", true), installed: false },
    ]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("- tools.nmap:");
    expect(request.toolsPreamble).not.toContain("tools.nikto");
  });

  it("tells the agent MCP tool paths are relative to the scanning host's workspace, once", async () => {
    mockListMcpTools.mockReturnValueOnce([mcpTool("tools.nmap", true), mcpTool("tools.ffuf", true)]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble?.match(/relative to its workspace folder/g)).toHaveLength(1);
    expect(request.toolsPreamble).toContain("Absolute paths and paths outside that folder are refused");
  });

  it("leaves the MCP path note out when no MCP tool is offered", async () => {
    mockListMcpTools.mockReturnValueOnce([mcpTool("tools.nmap", false)]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).not.toContain("relative to its workspace folder");
  });

  it("gates MCP tools by the agent's execTools allowlist too", async () => {
    mockListMcpTools.mockReturnValueOnce([mcpTool("tools.nmap", true), mcpTool("tools.httpx", true)]);
    mockGetAgent.mockResolvedValue({ ...fixtureAgent, execTools: ["tools.httpx"] });
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("tools.httpx");
    expect(request.toolsPreamble).not.toContain("tools.nmap");
  });

  it("refuses an MCP tool the agent's allowlist doesn't name, without requesting an execution", async () => {
    mockGetAgent.mockResolvedValue({ ...fixtureAgent, execTools: ["dig"] });
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.nmap", "arguments": ["127.0.0.2"]}']));

    const task = await createTask("test-agent", "objective", "proj-1");

    expect(task.status).toBe("waiting_guidance");
    expect(mockRequestExecution).not.toHaveBeenCalled();
  });

  it("prepends mission context to the tools preamble when the mission has scope/rules/etc configured", async () => {
    mockGetMission.mockResolvedValueOnce({
      id: "proj-1",
      name: "Acme Pentest",
      notes: "",
      createdAt: 0,
      description: "External web app assessment",
      scope: ["example.com", "*.example.com"],
      outOfScope: ["staging.example.com"],
      rules: "No automated DoS testing",
      status: "recon",
    });
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("Mission: Acme Pentest (status: recon)");
    expect(request.toolsPreamble).toContain("Description: External web app assessment");
    expect(request.toolsPreamble).toContain("Scope (authorized targets): example.com, *.example.com");
    expect(request.toolsPreamble).toContain("Out of scope (never target these): staging.example.com");
    expect(request.toolsPreamble).toContain("Rules of engagement: No automated DoS testing");
  });

  it("omits mission context entirely for a mission with no mission fields set", async () => {
    mockGetMission.mockResolvedValueOnce({ id: "proj-1", name: "Plain Mission", notes: "", createdAt: 0 });
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    await createTask("test-agent", "objective", "proj-1");

    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).not.toContain("Mission:");
  });

  it("never crashes tool-calling if the mission lookup for mission context fails", async () => {
    mockGetMission.mockRejectedValueOnce(new Error("disk error"));
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));

    const task = await createTask("test-agent", "objective", "proj-1");
    expect(task.status).toBe("completed");
  });

  it("rejects a tool request outside the agent's execTools allowlist without executing it", async () => {
    mockGetAgent.mockResolvedValue({ ...fixtureAgent, execTools: ["dig"] });
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nmap", "arguments": ["-sV", "example.com"]}']));

    const task = await createTask("test-agent", "objective", "proj-1");

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("waiting_guidance");
    expect(task.toolCallCount).toBe(1);
    expect(task.pendingExecutionId).toBeUndefined();
    expect(task.messages.some((m) => m.role === "tool" && m.content.includes("not permitted"))).toBe(true);
  });

  it("allows a tool request that is in the agent's execTools allowlist", async () => {
    mockGetAgent.mockResolvedValue({ ...fixtureAgent, execTools: ["dig"] });
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "dig", "arguments": ["example.com"]}']));
    const record = fixtureExecution({ toolId: "dig" });
    mockRequestExecution.mockResolvedValueOnce(record);

    const task = await createTask("test-agent", "objective", "proj-1");

    expect(mockRequestExecution).toHaveBeenCalledWith({
      tool: "dig",
      arguments: ["example.com"],
      missionId: "proj-1",
      agentId: "test-agent",
    });
    expect(task.status).toBe("waiting_confirmation");
  });

  it("marks the task cancelled and rethrows on RequestCancelledError", async () => {
    mockStreamAgentChat.mockImplementation(async function* () {
      throw new RequestCancelledError();
      // eslint-disable-next-line no-unreachable
      yield undefined as never;
    });

    await expect(createTask("test-agent", "objective", "proj-cancel")).rejects.toThrow(RequestCancelledError);

    const [task] = listTasks("proj-cancel");
    expect(task.status).toBe("cancelled");
  });

  it("marks the task failed when the agent call throws a non-cancellation error", async () => {
    mockStreamAgentChat.mockImplementation(async function* () {
      throw new Error("model exploded");
      // eslint-disable-next-line no-unreachable
      yield undefined as never;
    });

    const task = await createTask("test-agent", "objective", "proj-fail");

    expect(task.status).toBe("failed");
    expect(task.error).toBe("model exploded");
  });
});

describe("search_knowledge_base tool", () => {
  const indexedRagStatus: RagIndexStatus = {
    indexedAt: Date.now(),
    fileCount: 3,
    chunkCount: 12,
    embeddingModel: "test-embed-model",
    workspaceRoot: "/workspace",
  };

  it("skips confirmation entirely - never touches requestExecution or waiting_confirmation", async () => {
    mockGetRagStatus.mockReturnValue(indexedRagStatus);
    mockSearchKnowledgeBase.mockResolvedValue([
      { filePath: "auth.ts", startLine: 1, endLine: 10, text: "function login() {}", score: 0.9 },
    ]);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        '{"tool": "search_knowledge_base", "arguments": ["how does login work"]}',
        "Login is handled by the login() function.",
      ]),
    );

    const task = await createTask("test-agent", "How does auth work?", "proj-rag-1");

    expect(mockSearchKnowledgeBase).toHaveBeenCalledWith("how does login work");
    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("completed");
    expect(task.finalResponse).toBe("Login is handled by the login() function.");

    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(toolMessage).toBeDefined();
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed).toMatchObject({ tool: "search_knowledge_base", success: true });
    expect(parsed.stdout).toContain("auth.ts:1-10");
  });

  it("still counts against the tool-call cap", async () => {
    mockGetRagStatus.mockReturnValue(indexedRagStatus);
    mockSearchKnowledgeBase.mockResolvedValue([]);
    mockStreamAgentChat.mockImplementation(async function* () {
      yield {
        model: "test-model",
        created_at: "",
        message: { role: "assistant", content: '{"tool": "search_knowledge_base", "arguments": ["x"]}' },
        done: true,
      };
    });

    const task = await createTask("test-agent", "objective", "proj-rag-2");

    expect(task.status).toBe("max_executions_reached");
    expect(task.toolCallCount).toBe(env.maxOrchestratorToolCalls);
  });

  it("reports failure and recovers gracefully when the index is empty", async () => {
    mockGetRagStatus.mockReturnValue(emptyRagStatus);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        '{"tool": "search_knowledge_base", "arguments": ["anything"]}',
        "Understood, I'll answer without codebase context.",
      ]),
    );

    const task = await createTask("test-agent", "objective", "proj-rag-3");

    expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(JSON.parse(toolMessage!.content)).toMatchObject({ success: false });
  });

  it("reports failure and recovers gracefully when the search call itself throws", async () => {
    mockGetRagStatus.mockReturnValue(indexedRagStatus);
    mockSearchKnowledgeBase.mockRejectedValue(new Error("embedding model unavailable"));
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        '{"tool": "search_knowledge_base", "arguments": ["anything"]}',
        "Falling back to a plain answer.",
      ]),
    );

    const task = await createTask("test-agent", "objective", "proj-rag-4");

    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("embedding model unavailable");
  });
});

describe("query_findings tool", () => {
  it("skips confirmation entirely and returns matching findings", async () => {
    const missionId = "proj-findings-1";
    await createFinding(missionId, {
      type: "port",
      severity: "info",
      title: "Port 80/tcp open",
      description: "d",
      target: "example.com",
      value: "80/tcp",
    });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "query_findings", "arguments": []}', "There is one open port."]),
    );

    const task = await createTask("test-agent", "What's known?", missionId);

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed).toMatchObject({ tool: "query_findings", success: true });
    expect(parsed.stdout).toContain("Port 80/tcp open");
  });

  it("filters by type when a type argument is given", async () => {
    const missionId = "proj-findings-2";
    await createFinding(missionId, {
      type: "port",
      severity: "info",
      title: "Port A",
      description: "d",
      target: "t",
      value: "80/tcp",
    });
    await createFinding(missionId, {
      type: "technology",
      severity: "info",
      title: "nginx",
      description: "d",
      target: "t",
      value: "nginx",
    });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "query_findings", "arguments": ["technology"]}', "ok"]),
    );

    const task = await createTask("test-agent", "objective", missionId);
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.stdout).toContain("nginx");
    expect(parsed.stdout).not.toContain("80/tcp");
    expect(parsed).not.toHaveProperty("parsedOutput");
  });

  it("returns one finding in full, evidence included, when given its id", async () => {
    const missionId = "proj-findings-by-id";
    const finding = await createFinding(missionId, {
      type: "potential_vulnerability",
      severity: "medium",
      title: "Backup file exposed",
      description: "d",
      target: "example.com",
      value: "/backup.zip",
      evidence: "HTTP/1.1 200 OK content-length: 1048576",
    });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "query_findings", "arguments": ["${finding.id}"]}`, "ok"]),
    );

    const task = await createTask("test-agent", "objective", missionId);
    const parsed = JSON.parse(task.messages.find((m) => m.role === "tool")!.content);
    expect(parsed.success).toBe(true);
    expect(parsed.stdout).toContain("Backup file exposed");
    expect(parsed.stdout).toContain("content-length: 1048576");
  });

  it("still counts against the tool-call cap", async () => {
    mockStreamAgentChat.mockImplementation(async function* () {
      yield {
        model: "test-model",
        created_at: "",
        message: { role: "assistant", content: '{"tool": "query_findings", "arguments": []}' },
        done: true,
      };
    });

    const task = await createTask("test-agent", "objective", "proj-findings-cap");

    expect(task.status).toBe("max_executions_reached");
    expect(task.toolCallCount).toBe(env.maxOrchestratorToolCalls);
  });

  it("reports failure without crashing for an unrecognized type filter", async () => {
    const missionId = "proj-findings-3";
    await createFinding(missionId, {
      type: "port",
      severity: "info",
      title: "p",
      description: "d",
      target: "t",
      value: "80/tcp",
    });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "query_findings", "arguments": ["not-a-type"]}', "ok"]),
    );

    const task = await createTask("test-agent", "objective", missionId);
    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(JSON.parse(toolMessage!.content).success).toBe(false);
  });
});

describe("lookup_cves tool", () => {
  it("skips confirmation entirely and creates a linked cve finding", async () => {
    const missionId = "proj-cve-1";
    await createFinding(missionId, {
      type: "technology",
      severity: "info",
      title: "nginx",
      description: "d",
      target: "example.com",
      value: "nginx",
    });
    mockQueryNvd.mockResolvedValue([
      { id: "CVE-2021-1234", description: "d", cvssScore: 9.8, cvssSeverity: "critical", cvssVector: null, references: [] },
    ]);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "lookup_cves", "arguments": ["nginx"]}', "Found a critical CVE."]),
    );

    const task = await createTask("test-agent", "Check nginx for CVEs", missionId);

    expect(mockQueryNvd).toHaveBeenCalledWith("nginx");
    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("completed");

    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed).toMatchObject({ tool: "lookup_cves", success: true });
    expect(parsed.stdout).toContain("CVE-2021-1234");
    // Best-effort linked to the existing "nginx" technology finding's target, not "unknown".
    expect(getMissionFindings(missionId).find((f) => f.type === "cve")?.target).toBe("example.com");
  });

  it("falls back to target 'unknown' when no matching technology finding exists", async () => {
    const missionId = "proj-cve-2";
    mockQueryNvd.mockResolvedValue([
      { id: "CVE-2021-5678", description: "d", cvssScore: 5.0, cvssSeverity: "medium", cvssVector: null, references: [] },
    ]);
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "lookup_cves", "arguments": ["apache"]}', "ok"]));

    const task = await createTask("test-agent", "objective", missionId);
    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(JSON.parse(toolMessage!.content).success).toBe(true);
    expect(getMissionFindings(missionId).find((f) => f.type === "cve")?.target).toBe("unknown");
  });

  it("still counts against the tool-call cap", async () => {
    mockQueryNvd.mockResolvedValue([]);
    mockStreamAgentChat.mockImplementation(async function* () {
      yield {
        model: "test-model",
        created_at: "",
        message: { role: "assistant", content: '{"tool": "lookup_cves", "arguments": ["nginx"]}' },
        done: true,
      };
    });

    const task = await createTask("test-agent", "objective", "proj-cve-cap");

    expect(task.status).toBe("max_executions_reached");
    expect(task.toolCallCount).toBe(env.maxOrchestratorToolCalls);
  });

  it("reports failure without crashing when no product name argument is given", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "lookup_cves", "arguments": []}', "ok"]));

    const task = await createTask("test-agent", "objective", "proj-cve-3");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(JSON.parse(toolMessage!.content).success).toBe(false);
  });

  it("reports failure and recovers gracefully when the NVD lookup itself throws", async () => {
    mockQueryNvd.mockRejectedValue(new Error("NVD API rate limit exceeded"));
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "lookup_cves", "arguments": ["nginx"]}', "Falling back to a plain answer."]),
    );

    const task = await createTask("test-agent", "objective", "proj-cve-4");

    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("rate limit");
  });
});

describe("create_finding tool", () => {
  const validPayload = JSON.stringify({
    type: "potential_vulnerability",
    severity: "high",
    title: "Reflected XSS in search",
    description: "The q parameter is reflected unescaped.",
    target: "example.com",
    value: "/search?q",
    parameter: "q",
    impact: "Session hijack via stolen cookies",
    reproductionSteps: "1. Send a crafted q value\n2. Observe it reflected unescaped",
    evidence: "raw HTTP exchange",
  });
  // The run whose output that evidence quotes - an agent finding must quote recorded output.
  const backingRun = fixtureExecution({
    id: "run-backing-1",
    result: { ...fixtureExecution().result!, stdout: "GET /search?q=<script> - raw HTTP exchange follows\n" },
  });
  beforeEach(() => mockListExecutions.mockReturnValue([backingRun]));
  afterEach(() => mockListExecutions.mockReturnValue([]));

  it("is always listed in the preamble, with no precondition", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));
    await createTask("test-agent", "objective", "proj-create-finding-preamble");
    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("create_finding");
  });

  it("skips confirmation entirely and records a real finding with source 'agent'", async () => {
    const missionId = "proj-create-finding-1";
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "create_finding", "arguments": [${JSON.stringify(validPayload)}]}`, "Recorded."]),
    );

    const task = await createTask("recon-agent", "find bugs", missionId);

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed).toMatchObject({ tool: "create_finding", success: true });

    const [finding] = getMissionFindings(missionId);
    expect(finding).toMatchObject({
      type: "potential_vulnerability",
      severity: "high",
      title: "Reflected XSS in search",
      source: "agent",
      tool: "recon-agent",
      parameter: "q",
      impact: "Session hijack via stolen cookies",
    });
    expect(finding.relatedAgents).toEqual(["recon-agent"]);
    expect(finding.evidence).toEqual([
      {
        id: expect.any(String),
        type: "agent_reasoning",
        content: "raw HTTP exchange",
        executionId: "run-backing-1",
        createdAt: expect.any(Number),
        agentId: "recon-agent",
      },
    ]);
  });

  it("refuses a finding that copies the example's placeholders instead of recording it", async () => {
    const missionId = "proj-create-finding-copied";
    const copied = JSON.stringify({
      type: "potential_vulnerability",
      severity: "medium",
      title: `<${EXAMPLE_PLACEHOLDERS.title}>`,
      description: "x",
      target: "example.com",
      value: "/",
    });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "create_finding", "arguments": [${JSON.stringify(copied)}]}`, "Nothing to record."]),
    );

    const task = await createTask("recon-agent", "find bugs", missionId);

    const result = JSON.parse(task.messages.find((m) => m.role === "tool")!.content);
    expect(result).toMatchObject({ tool: "create_finding", success: false });
    expect(getMissionFindings(missionId)).toEqual([]);
  });

  it("refuses an asset that copies the example's placeholder", async () => {
    const missionId = "proj-upsert-asset-copied";
    const copied = JSON.stringify({ type: "subdomain", value: EXAMPLE_PLACEHOLDERS.assetValue });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "upsert_asset", "arguments": [${JSON.stringify(copied)}]}`, "Nothing to record."]),
    );

    const task = await createTask("recon-agent", "find hosts", missionId);

    const result = JSON.parse(task.messages.find((m) => m.role === "tool")!.content);
    expect(result).toMatchObject({ tool: "upsert_asset", success: false });
  });

  it("reports a validation error and recovers instead of crashing on malformed JSON", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "create_finding", "arguments": ["not json"]}', "ok"]),
    );

    const task = await createTask("test-agent", "objective", "proj-create-finding-2");

    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("not valid JSON");
  });

  it("rejects an attempt to create a 'confirmed_vulnerability' directly", async () => {
    const badPayload = JSON.stringify({
      type: "confirmed_vulnerability",
      severity: "high",
      title: "x",
      description: "d",
      target: "t",
      value: "v",
    });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "create_finding", "arguments": [${JSON.stringify(badPayload)}]}`, "ok"]),
    );

    const task = await createTask("test-agent", "objective", "proj-create-finding-3");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("confirmed_vulnerability");
    expect(getMissionFindings("proj-create-finding-3")).toHaveLength(0);
  });

  /** A create_finding call that differs each time - an exact repeat of a recorded call finishes the
   * task instead (see the validate_finding tests). */
  function distinctFindingCall(n: number): string {
    const payload = JSON.stringify({ ...JSON.parse(validPayload), value: `value-${n}` });
    return `{"tool": "create_finding", "arguments": [${JSON.stringify(payload)}]}`;
  }

  it("counts against its own record-call cap, not the tool-call cap", async () => {
    let call = 0;
    mockStreamAgentChat.mockImplementation(async function* () {
      yield { model: "test-model", created_at: "", message: { role: "assistant", content: distinctFindingCall(call++) }, done: true };
    });

    const task = await createTask("test-agent", "objective", "proj-create-finding-cap");

    expect(task.status).toBe("max_executions_reached");
    expect(task.recordCallCount).toBe(env.maxOrchestratorRecordCalls);
    expect(task.toolCallCount).toBe(env.maxOrchestratorRecordCalls);
    expect(task.error).toContain("MAX_ORCHESTRATOR_RECORD_CALLS");
  });

  it("refuses a finding whose evidence no recorded output contains, or that has none", async () => {
    const invented = JSON.stringify({ ...JSON.parse(validPayload), evidence: "X-Powered-By: PHP/5.6.40" });
    const bare = JSON.stringify({ ...JSON.parse(validPayload), evidence: undefined });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        `{"tool": "create_finding", "arguments": [${JSON.stringify(invented)}]}`,
        `{"tool": "create_finding", "arguments": [${JSON.stringify(bare)}]}`,
        "Nothing else to record.",
      ]),
    );

    const task = await createTask("web-analyzer", "objective", "proj-create-finding-ungrounded");

    const results = task.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
    expect(results.map((r) => r.success)).toEqual([false, false]);
    expect(results[0].message).toMatch(/No tool output in this mission contains the evidence you gave/);
    expect(results[1].message).toMatch(/You gave no evidence/);
    expect(getMissionFindings("proj-create-finding-ungrounded")).toEqual([]);
  });

  it("links the finding to the run its evidence quotes, so it counts as backed", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "create_finding", "arguments": [${JSON.stringify(validPayload)}]}`, "Recorded."]),
    );
    await createTask("web-analyzer", "objective", "proj-create-finding-linked");
    expect(getMissionFindings("proj-create-finding-linked")[0].executionIds).toEqual(["run-backing-1"]);
  });

  it("lets a task record more than the tool-call cap's worth of findings", async () => {
    const records = env.maxOrchestratorToolCalls + 5;
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([...Array.from({ length: records }, (_, n) => distinctFindingCall(n)), "Done."]),
    );

    const task = await createTask("test-agent", "objective", "proj-create-finding-many");

    expect(task.status).toBe("completed");
    expect(task.finalResponse).toBe("Done.");
    expect(task.toolCallCount).toBe(records);
    expect(task.recordCallCount).toBe(records);
    expect(getMissionFindings("proj-create-finding-many")).toHaveLength(records);
  });

  it("still stops other calls at the tool-call cap when record calls are mixed in", async () => {
    mockQueryNvd.mockResolvedValue([]);
    let call = 0;
    mockStreamAgentChat.mockImplementation(async function* () {
      const n = call++;
      const content = n % 2 === 0 ? distinctFindingCall(n) : `{"tool": "lookup_cves", "arguments": ["nginx ${n}"]}`;
      yield { model: "test-model", created_at: "", message: { role: "assistant", content }, done: true };
    });

    const task = await createTask("test-agent", "objective", "proj-create-finding-mixed");

    expect(task.status).toBe("max_executions_reached");
    expect(task.error).toContain("MAX_ORCHESTRATOR_TOOL_CALLS");
    expect(task.toolCallCount - (task.recordCallCount ?? 0)).toBe(env.maxOrchestratorToolCalls);
  });
});

const VALIDATOR = "vulnerability-validator";

describe("validate_finding tool", () => {
  async function fixtureFindingFor(missionId: string) {
    return createFinding(missionId, {
      type: "potential_vulnerability",
      severity: "medium",
      title: "Reflected XSS",
      description: "Reflected unescaped.",
      target: "example.com",
      value: "/search?q",
    });
  }

  /** A completed nmap run already in the mission. The validator's identical request is answered from it,
   * so the task has a run to rest a "confirmed" on. Returns that request. */
  function givenRecordedRun(missionId: string): string {
    const run = fixtureExecution({
      missionId,
      toolId: "tools.nmap",
      mcp: { serverId: "tools", toolName: "nmap" },
      arguments: ["127.0.0.1"],
      finishedAt: Date.now() - 60_000,
    });
    mockListExecutions.mockReturnValue([run]);
    mockGetExecution.mockImplementation((id) => (id === run.id ? run : undefined));
    return JSON.stringify({ tool: "tools.nmap", arguments: ["127.0.0.1"] });
  }

  afterEach(() => mockListExecutions.mockReturnValue([]));

  it("finishes the task when a local model repeats a verdict it already recorded", async () => {
    const missionId = "proj-validate-repeat";
    const finding = await fixtureFindingFor(missionId);
    const call = `{"tool": "validate_finding", "arguments": [${JSON.stringify(
      JSON.stringify({ findingId: finding.id, verdict: "false_positive", notes: "not reflected" }),
    )}]}`;
    mockStreamAgentChat.mockImplementation(repliesGenerator([call, call, call, "never reached"]));
    const evidenceBefore = finding.evidence.length;

    const task = await createTask(VALIDATOR, "objective", missionId);

    expect(task.status).toBe("completed");
    expect(task.toolCallCount).toBe(1);
    expect(task.finalResponse).toContain("false_positive");
    expect(finding.evidence.length).toBe(evidenceBefore + 1);
  });

  it("still lets a different call through after a recorded one", async () => {
    const missionId = "proj-validate-different";
    const finding = await fixtureFindingFor(missionId);
    const verdict = (notes: string) =>
      `{"tool": "validate_finding", "arguments": [${JSON.stringify(JSON.stringify({ findingId: finding.id, verdict: "false_positive", notes }))}]}`;
    mockStreamAgentChat.mockImplementation(repliesGenerator([verdict("first"), verdict("second"), "Done."]));

    const task = await createTask(VALIDATOR, "objective", missionId);

    expect(task.toolCallCount).toBe(2);
    expect(task.finalResponse).toBe("Done.");
  });

  it("doesn't finish on a repeat of a call that failed", async () => {
    const call = `{"tool": "validate_finding", "arguments": [${JSON.stringify(
      JSON.stringify({ findingId: "no-such-finding", verdict: "confirmed", notes: "x" }),
    )}]}`;
    mockStreamAgentChat.mockImplementation(repliesGenerator([call, call, "Gave up."]));

    const task = await createTask(VALIDATOR, "objective", "proj-validate-failed-repeat");

    expect(task.toolCallCount).toBe(2);
    expect(task.finalResponse).toBe("Gave up.");
  });

  it("is always listed in the preamble, with no precondition", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));
    await createTask(VALIDATOR, "objective", "proj-validate-finding-preamble");
    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain("validate_finding");
  });

  it("records a verdict, severity, and reasoning-as-evidence against an existing finding in the same mission", async () => {
    const missionId = "proj-validate-finding-1";
    const finding = await createFinding(missionId, {
      type: "potential_vulnerability",
      severity: "medium",
      title: "Reflected XSS in search",
      description: "The q parameter is reflected unescaped.",
      target: "example.com",
      value: "/search?q",
    });

    const payload = JSON.stringify({
      findingId: finding.id,
      verdict: "confirmed",
      severity: "high",
      notes: "Reproduced against /search?q=<script>...; reflected unescaped in response body.",
    });
    const run = givenRecordedRun(missionId);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([run, `{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "Validated."]),
    );

    const task = await createTask("vulnerability-validator", "validate this finding", missionId);

    expect(task.status).toBe("completed");
    const toolMessage = task.messages.filter((m) => m.role === "tool").at(-1);
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed).toMatchObject({ tool: "validate_finding", success: true });

    const [updated] = getMissionFindings(missionId);
    expect(updated.status).toBe("confirmed");
    expect(updated.severity).toBe("high");
    expect(updated.validatedBy).toBe("vulnerability-validator");
    expect(updated.relatedAgents).toContain("vulnerability-validator");
    expect(updated.evidence).toContainEqual(
      expect.objectContaining({
        type: "agent_reasoning",
        content: "Reproduced against /search?q=<script>...; reflected unescaped in response body.",
        agentId: "vulnerability-validator",
      }),
    );
  });

  describe("a duplicate verdict", () => {
    async function verdictResult(missionId: string, verdict: Record<string, unknown>) {
      const call = `{"tool": "validate_finding", "arguments": [${JSON.stringify(JSON.stringify(verdict))}]}`;
      mockStreamAgentChat.mockImplementation(repliesGenerator([call, "Done."]));
      const task = await createTask(VALIDATOR, "validate this finding", missionId);
      return JSON.parse(task.messages.filter((m) => m.role === "tool").at(-1)!.content);
    }

    it("is refused without duplicateOf, and the finding is left as it was", async () => {
      const missionId = "proj-dup-missing";
      const finding = await fixtureFindingFor(missionId);

      const result = await verdictResult(missionId, { findingId: finding.id, verdict: "duplicate", notes: "Same as an existing one." });

      expect(result).toMatchObject({ tool: "validate_finding", success: false });
      expect(result.message).toContain('needs the earlier finding\'s id in "duplicateOf"');
      expect(getMissionFindings(missionId)[0].status).toBe(finding.status);
    });

    it("is refused when duplicateOf isn't another finding in this mission", async () => {
      const missionId = "proj-dup-unknown";
      const finding = await fixtureFindingFor(missionId);
      const elsewhere = await fixtureFindingFor("proj-dup-other-mission");

      for (const duplicateOf of ["no-such-finding", finding.id, elsewhere.id]) {
        const result = await verdictResult(missionId, { findingId: finding.id, verdict: "duplicate", notes: "Same.", duplicateOf });
        expect(result).toMatchObject({ success: false });
        expect(result.message).toContain("must be the id of another finding in this mission");
      }
      expect(getMissionFindings(missionId)[0].duplicateOf).toBeUndefined();
    });

    it("records which finding it repeats", async () => {
      const missionId = "proj-dup-ok";
      const original = await fixtureFindingFor(missionId);
      const repeat = await createFinding(missionId, {
        type: "potential_vulnerability",
        severity: "medium",
        title: "XSS in search again",
        description: "Same parameter.",
        target: "example.com",
        value: "/search?q=1",
      });

      const result = await verdictResult(missionId, { findingId: repeat.id, verdict: "duplicate", notes: "Same as the first.", duplicateOf: original.id });

      expect(result).toMatchObject({ tool: "validate_finding", success: true });
      const updated = getMissionFindings(missionId).find((f) => f.id === repeat.id)!;
      expect(updated).toMatchObject({ status: "duplicate", duplicateOf: original.id });
    });

    async function twoFindings(missionId: string, repeatSeverity: "medium" | "high" = "medium") {
      const original = await fixtureFindingFor(missionId);
      const repeat = await createFinding(missionId, {
        type: "potential_vulnerability",
        severity: repeatSeverity,
        title: "Repeat",
        description: "Again.",
        target: "example.com",
        value: `/repeat-${repeatSeverity}`,
      });
      return { original, repeat };
    }

    it("takes the earlier finding from the notes when they name exactly one", async () => {
      const missionId = "proj-dup-from-notes";
      const { original, repeat } = await twoFindings(missionId);

      const notes = `The finding is a duplicate of 'Reflected XSS' (id: ${original.id.toUpperCase()}).`;
      const result = await verdictResult(missionId, { findingId: repeat.id, verdict: "duplicate", notes });

      expect(result).toMatchObject({ success: true });
      expect(getMissionFindings(missionId).find((f) => f.id === repeat.id)?.duplicateOf).toBe(original.id);
    });

    it("doesn't guess when the notes name two other findings", async () => {
      const missionId = "proj-dup-two-in-notes";
      const { original, repeat } = await twoFindings(missionId);
      const third = await createFinding(missionId, {
        type: "potential_vulnerability",
        severity: "medium",
        title: "Third",
        description: "x",
        target: "example.com",
        value: "/third",
      });

      const notes = `Same as ${original.id} or ${third.id}.`;
      const result = await verdictResult(missionId, { findingId: repeat.id, verdict: "duplicate", notes });

      expect(result).toMatchObject({ success: false });
      expect(result.message).toContain('needs the earlier finding\'s id in "duplicateOf"');
    });

    it("is refused when the earlier finding is rated lower, so a real issue isn't hidden behind a lesser one", async () => {
      const missionId = "proj-dup-lower";
      const { original, repeat } = await twoFindings(missionId, "high");

      const result = await verdictResult(missionId, { findingId: repeat.id, verdict: "duplicate", notes: "Same.", duplicateOf: original.id });

      expect(result).toMatchObject({ success: false });
      expect(result.message).toContain("is rated medium, lower than this finding's high");
      expect(getMissionFindings(missionId).find((f) => f.id === repeat.id)?.status).toBe("potential");

      // The verdict's own severity counts: rated down to the original's, it is a repeat.
      const lowered = await verdictResult(missionId, {
        findingId: repeat.id,
        verdict: "duplicate",
        severity: "medium",
        notes: "Same, overrated.",
        duplicateOf: original.id,
      });
      expect(lowered).toMatchObject({ success: true });
    });

    it("is described in the preamble", async () => {
      mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));
      await createTask(VALIDATOR, "objective", "proj-dup-preamble");
      const [[request]] = mockStreamAgentChat.mock.calls;
      expect(request.toolsPreamble).toContain('"duplicateOf": the id of the earlier finding');
    });
  });

  it("shows a placeholder example, not a concrete verdict worth copying", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));
    await createTask(VALIDATOR, "objective", "proj-validate-placeholder-preamble");
    const [[request]] = mockStreamAgentChat.mock.calls;
    expect(request.toolsPreamble).toContain(`<${EXAMPLE_PLACEHOLDERS.notes}>`);
    expect(request.toolsPreamble).not.toContain("Reflected XSS");
    expect(request.toolsPreamble).not.toContain("/search?q");
  });

  it("refuses a verdict whose notes are the example's placeholder, even with a completed run", async () => {
    const missionId = "proj-validate-copied-example";
    const finding = await fixtureFindingFor(missionId);
    const payload = JSON.stringify({ findingId: finding.id, verdict: "confirmed", notes: `<${EXAMPLE_PLACEHOLDERS.notes}>` });
    const run = givenRecordedRun(missionId);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([run, `{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "Done."]),
    );

    const task = await createTask(VALIDATOR, "validate this finding", missionId);

    const result = JSON.parse(task.messages.filter((m) => m.role === "tool").at(-1)!.content);
    expect(result).toMatchObject({ tool: "validate_finding", success: false });
    expect(result.message).toContain("placeholder from the tool's example");
    const [unchanged] = getMissionFindings(missionId);
    expect(unchanged.status).toBe(finding.status);
    expect(unchanged.validatedBy).toBeUndefined();
  });

  it("refuses \"confirmed\" when the task has no completed run, and leaves the finding as it was", async () => {
    const missionId = "proj-validate-no-run";
    const finding = await fixtureFindingFor(missionId);
    const payload = JSON.stringify({ findingId: finding.id, verdict: "confirmed", notes: "Looks real from the description." });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "Couldn't check it."]),
    );

    const task = await createTask(VALIDATOR, "objective", missionId);

    const parsed = JSON.parse(task.messages.find((m) => m.role === "tool")!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("needs a completed tool run");
    const [unchanged] = getMissionFindings(missionId);
    expect(unchanged.status).toBe("potential");
    expect(unchanged.validatedBy).toBeUndefined();
  });

  it("doesn't count a run that didn't complete", async () => {
    const missionId = "proj-validate-rejected-run";
    const finding = await fixtureFindingFor(missionId);
    const rejected = fixtureExecution({ missionId, toolId: "nmap", status: "rejected" });
    mockRequestExecution.mockResolvedValue(rejected);
    mockGetExecution.mockImplementation((id) => (id === rejected.id ? rejected : undefined));
    const payload = JSON.stringify({ findingId: finding.id, verdict: "confirmed", notes: "n" });

    const task = await createTask(VALIDATOR, "objective", missionId);
    task.toolExecutionIds.push(rejected.id);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "ok"]),
    );
    const continued = await continueTask(task.id, "record your verdict");

    const verdictResult = JSON.parse(continued.messages.filter((m) => m.role === "tool").at(-1)!.content);
    expect(verdictResult.message).toContain("needs a completed tool run");
    const [unchanged] = getMissionFindings(missionId);
    expect(unchanged.status).toBe("potential");
  });

  it("still accepts a refuting verdict without a run", async () => {
    const missionId = "proj-validate-refute";
    const finding = await fixtureFindingFor(missionId);
    const payload = JSON.stringify({ findingId: finding.id, verdict: "false_positive", notes: "Description doesn't hold up." });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "Done."]),
    );

    await createTask(VALIDATOR, "objective", missionId);

    const [updated] = getMissionFindings(missionId);
    expect(updated.status).toBe("false_positive");
    expect(updated.validationExecutionIds).toEqual([]);
  });

  it("rejects a findingId that belongs to a different mission", async () => {
    const otherMissionFinding = await createFinding("proj-validate-finding-other", {
      type: "potential_vulnerability",
      severity: "low",
      title: "x",
      description: "d",
      target: "t",
      value: "v",
    });

    const payload = JSON.stringify({ findingId: otherMissionFinding.id, verdict: "confirmed", notes: "n" });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "ok"]),
    );

    const task = await createTask(VALIDATOR, "objective", "proj-validate-finding-2");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("No finding");
  });

  it("reports a validation error and recovers instead of crashing on an invalid verdict", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "validate_finding", "arguments": ["{\\"findingId\\":\\"x\\",\\"verdict\\":\\"maybe\\",\\"notes\\":\\"n\\"}"]}', "ok"]),
    );

    const task = await createTask(VALIDATOR, "objective", "proj-validate-finding-3");

    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("verdict");
  });

  it("requires non-empty notes explaining the reasoning", async () => {
    const finding = await createFinding("proj-validate-finding-4", {
      type: "potential_vulnerability",
      severity: "low",
      title: "x",
      description: "d",
      target: "t",
      value: "v",
    });
    const payload = JSON.stringify({ findingId: finding.id, verdict: "false_positive", notes: "" });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": [${JSON.stringify(payload)}]}`, "ok"]),
    );

    const task = await createTask(VALIDATOR, "objective", "proj-validate-finding-4");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    const parsed = JSON.parse(toolMessage!.content);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain("notes");
  });
});

describe("a finding or verdict written as text instead of recorded", () => {
  const writtenFinding = {
    type: "potential_vulnerability",
    severity: "high",
    title: "Reflected XSS in search",
    description: "q is reflected.",
    target: "example.com",
    value: "/search?q",
  } as const;
  const asMarkdown = (value: unknown) => "Here's what I found:\n```json\n" + JSON.stringify(value, null, 2) + "\n```";
  const lastToolMessage = (task: { messages: { role: string; content: string }[] }) =>
    task.messages.filter((m) => m.role === "tool").at(-1)?.content ?? "";

  it("sends the reply back once, and records the finding the model then calls the tool for", async () => {
    const missionId = "proj-written-finding";
    const evidence = "<input name=q value=<script>alert(1)</script>>";
    mockListExecutions.mockReturnValue([fixtureExecution({ result: { ...fixtureExecution().result!, stdout: `<form>${evidence}</form>` } })]);
    const call = `{"tool": "create_finding", "arguments": [${JSON.stringify(JSON.stringify({ ...writtenFinding, evidence }))}]}`;
    mockStreamAgentChat.mockImplementation(repliesGenerator([asMarkdown(writtenFinding), call, "Recorded."]));

    const task = await createTask("test-agent", "objective", missionId);

    expect(task.status).toBe("completed");
    expect(task.finalResponse).toBe("Recorded.");
    expect(task.recordingCorrections).toBe(1);
    const correction = task.messages.find((m) => m.role === "tool")!.content;
    expect(correction).toContain("Nothing was recorded");
    expect(correction).toContain("Drop any finding no tool output supports");
    expect(getMissionFindings(missionId).map((f) => f.title)).toEqual(["Reflected XSS in search"]);
    mockListExecutions.mockReturnValue([]);
  });

  it("sends back a final reply that ends in a question, once", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(["The home page looks ordinary. Would you like me to check the headers?", "Nothing notable on the home page."]),
    );

    const task = await createTask("web-analyzer", "objective", "proj-question");

    expect(task.status).toBe("completed");
    expect(task.recordingCorrections).toBe(1);
    expect(lastToolMessage(task)).toMatch(/Nobody answers questions during a work order/);
    expect(task.finalResponse).toBe("Nothing notable on the home page.");
  });

  it("recognizes findings nested in a wrapper object", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator([asMarkdown({ findings: [writtenFinding] }), "Nothing to record."]));

    const task = await createTask("test-agent", "objective", "proj-written-nested");

    expect(task.recordingCorrections).toBe(1);
    expect(task.finalResponse).toBe("Nothing to record.");
    expect(task.toolCallCount).toBe(0);
  });

  it("stops sending it back after MAX_RECORDING_CORRECTIONS and lets the task end", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator([asMarkdown(writtenFinding)]));

    const task = await createTask("test-agent", "objective", "proj-written-cap");

    expect(task.status).toBe("completed");
    expect(task.recordingCorrections).toBe(2);
    expect(task.finalResponse).toContain("Reflected XSS in search");
  });

  it("leaves a plain-text answer and a tool request alone", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['Port 80 is open ({"port": 80}).']));

    const task = await createTask("test-agent", "objective", "proj-written-plain");

    expect(task.recordingCorrections).toBeUndefined();
    expect(task.finalResponse).toContain("Port 80 is open");
  });

  it("asks a validator that ended in prose for its verdict", async () => {
    const missionId = "proj-validator-prose";
    const finding = await createFinding(missionId, { ...writtenFinding });
    const verdict = JSON.stringify({ findingId: finding.id, verdict: "false_positive", notes: "Not reflected." });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        "I checked it and it doesn't look real.",
        `{"tool": "validate_finding", "arguments": [${JSON.stringify(verdict)}]}`,
        "Done.",
      ]),
    );

    const task = await createTask(VALIDATOR, "validate", missionId);

    expect(task.recordingCorrections).toBe(1);
    expect(task.messages.find((m) => m.role === "tool")!.content).toContain("No verdict was recorded");
    expect(getMissionFindings(missionId)[0].status).toBe("false_positive");
    expect(lastToolMessage(task)).toContain("false_positive");
  });

  it("doesn't ask again once the validator has called validate_finding, even if it was refused", async () => {
    const missionId = "proj-validator-refused";
    const finding = await createFinding(missionId, { ...writtenFinding });
    const verdict = JSON.stringify({ findingId: finding.id, verdict: "confirmed", notes: "Looks real." });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": [${JSON.stringify(verdict)}]}`, "I couldn't run anything."]),
    );

    const task = await createTask(VALIDATOR, "validate", missionId);

    expect(task.recordingCorrections).toBeUndefined();
    expect(task.finalResponse).toBe("I couldn't run anything.");
  });
});

describe("resumeTask", () => {
  it("throws TaskNotFoundError for an unknown id", async () => {
    await expect(resumeTask("nope")).rejects.toThrow(TaskNotFoundError);
  });

  it("throws InvalidTaskStateError when the task isn't waiting on a confirmation", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["done"]));
    const task = await createTask("test-agent", "objective", "proj-2");

    await expect(resumeTask(task.id)).rejects.toThrow(InvalidTaskStateError);
  });

  it("keeps using the task's model override on a resumed step", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": []}', "Done."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-2", undefined, undefined, "override-model");

    mockGetExecution.mockReturnValue({ ...record, status: "completed" });
    await resumeTask(task.id);

    const lastCall = mockStreamAgentChat.mock.calls.at(-1);
    expect(lastCall?.[0]).toEqual(expect.objectContaining({ model: "override-model" }));
  });

  it("throws InvalidTaskStateError when the pending execution is still pending/running", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-3");

    mockGetExecution.mockReturnValue(record);
    await expect(resumeTask(task.id)).rejects.toThrow(InvalidTaskStateError);
  });

  it("feeds a rejected execution back as {rejected:true} and continues", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": []}', "Understood, skipping that."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-4");

    mockGetExecution.mockReturnValue({ ...record, status: "rejected" });
    const resumed = await resumeTask(task.id);

    expect(resumed.status).toBe("completed");
    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    expect(toolMessage && JSON.parse(toolMessage.content)).toEqual({
      rejected: true,
      message: "The user rejected this tool execution.",
    });
  });

  it("feeds a completed execution's full result (incl. parsedOutput) back and continues", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "list_directory", "arguments": ["."]}', "Here's the listing."]),
    );
    const record = fixtureExecution({
      status: "pending_confirmation",
      toolId: "list_directory",
    });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-5");

    const finished = fixtureExecution({
      ...record,
      status: "completed",
      result: { ...record.result!, parsedOutput: ["a.txt", "b.txt"] },
    });
    mockGetExecution.mockReturnValue(finished);
    const resumed = await resumeTask(task.id);

    expect(resumed.status).toBe("completed");
    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    const parsed = toolMessage && JSON.parse(toolMessage.content);
    expect(parsed.parsedOutput).toEqual(["a.txt", "b.txt"]);
    expect(parsed.stdout).toBe(record.result!.stdout);
  });

  it("truncates a large stdout/stderr before storing it in the task transcript", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": ["-c", "big"]}', "Done."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-transcript-1");

    const hugeStdout = "x".repeat(10_000);
    const hugeStderr = "e".repeat(10_000);
    mockGetExecution.mockReturnValue(
      fixtureExecution({
        ...record,
        status: "completed",
        result: { ...record.result!, stdout: hugeStdout, stderr: hugeStderr },
      }),
    );
    const resumed = await resumeTask(task.id);

    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    const parsed = toolMessage && JSON.parse(toolMessage.content);
    expect(Buffer.byteLength(parsed.stdout, "utf-8")).toBeLessThan(hugeStdout.length);
    expect(parsed.stdout).toMatch(/\.\.\.\[truncated, showing 4000 of 10000 bytes\]$/);
    expect(parsed.stderr).toMatch(/\.\.\.\[truncated, showing 4000 of 10000 bytes\]$/);
  });

  it("leaves stdout/stderr untouched when under the truncation cap", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": []}', "Done."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-transcript-2");

    mockGetExecution.mockReturnValue(fixtureExecution({ ...record, status: "completed" }));
    const resumed = await resumeTask(task.id);

    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    const parsed = toolMessage && JSON.parse(toolMessage.content);
    expect(parsed.stdout).toBe("hi\n");
    expect(parsed.stdout).not.toContain("truncated");
  });

  it("caps a large array parsedOutput by item count, not just by bytes", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "subfinder", "arguments": ["-d", "example.com"]}', "Done."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "subfinder" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-transcript-3");

    const manySubdomains = Array.from({ length: 500 }, (_, i) => `sub${i}.example.com`);
    mockGetExecution.mockReturnValue(
      fixtureExecution({
        ...record,
        status: "completed",
        result: { ...record.result!, parsedOutput: manySubdomains },
      }),
    );
    const resumed = await resumeTask(task.id);

    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    const parsed = toolMessage && JSON.parse(toolMessage.content);
    expect(parsed.parsedOutput).toHaveLength(201); // 200 items + one truncation-note entry
    expect(parsed.parsedOutput[0]).toBe("sub0.example.com");
    expect(parsed.parsedOutput.at(-1)).toMatch(/truncated, showing 200 of 500 items/);
  });

  it("falls back to a truncated serialized string for an oversized object parsedOutput", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "nuclei", "arguments": ["-u", "https://example.com"]}', "Done."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "nuclei" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-transcript-4");

    const bigObject = { findings: Array.from({ length: 1000 }, (_, i) => ({ id: i, note: "x".repeat(20) })) };
    mockGetExecution.mockReturnValue(
      fixtureExecution({
        ...record,
        status: "completed",
        result: { ...record.result!, parsedOutput: bigObject },
      }),
    );
    const resumed = await resumeTask(task.id);

    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    const parsed = toolMessage && JSON.parse(toolMessage.content);
    expect(typeof parsed.parsedOutput).toBe("string");
    expect(parsed.parsedOutput).toContain("...[truncated");
  });

  it("reaches max_time_reached once the task has used up its agent time", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-6");
    mockGetExecution.mockReturnValue({ ...record, status: "rejected" });
    task.activeMs = env.maxOrchestratorTaskTimeMs + 1000;

    const resumed = await resumeTask(task.id);
    expect(resumed.status).toBe("max_time_reached");
    expect(resumed.error).toContain("MAX_ORCHESTRATOR_TASK_TIME_MS");
  });

  it("doesn't count time spent waiting on a human against the time cap", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}', "All done."]));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-6b");
    mockGetExecution.mockReturnValue({ ...record, status: "rejected" });

    vi.useFakeTimers();
    vi.setSystemTime(new Date(task.createdAt + env.maxOrchestratorTaskTimeMs + 1000));

    const resumed = await resumeTask(task.id);
    expect(resumed.status).toBe("completed");
  });

  it("pauses at waiting_guidance (instead of auto-continuing) when the execution failed", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-7");

    const failed = fixtureExecution({
      ...record,
      status: "failed",
      result: { ...record.result!, success: false, exitCode: 1, stderr: "command not found" },
    });
    mockGetExecution.mockReturnValue(failed);
    const resumed = await resumeTask(task.id);

    expect(resumed.status).toBe("waiting_guidance");
    // The failed result is still recorded in the transcript, and the pending execution id is kept
    // around (not cleared) so the UI can still show what actually failed.
    expect(resumed.pendingExecutionId).toBe(record.id);
    const toolMessage = resumed.messages.find((m) => m.role === "tool");
    const parsed = toolMessage && JSON.parse(toolMessage.content);
    expect(parsed.success).toBe(false);
    expect(parsed.stderr).toBe("command not found");
    // Only one agent call so far (the initial tool request) - it hasn't auto-continued.
    expect(mockStreamAgentChat).toHaveBeenCalledTimes(1);
  });

  it("pauses at waiting_guidance when the execution was forcibly cancelled", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-7b");

    mockGetExecution.mockReturnValue({ ...record, status: "cancelled", result: { ...record.result!, success: false, cancelled: true } });
    const resumed = await resumeTask(task.id);

    expect(resumed.status).toBe("waiting_guidance");
  });
});

describe("provideGuidance", () => {
  it("throws TaskNotFoundError for an unknown id", async () => {
    await expect(provideGuidance("nope", undefined)).rejects.toThrow(TaskNotFoundError);
  });

  it("throws InvalidTaskStateError when the task isn't waiting on guidance", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["done"]));
    const task = await createTask("test-agent", "objective", "proj-8");

    expect(task.status).toBe("completed");
    await expect(provideGuidance(task.id, undefined)).rejects.toThrow(InvalidTaskStateError);
  });

  it("continues without adding a message when no note is given", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}', "Fine, here's 7."]));
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));
    const task = await createTask("test-agent", "objective", "proj-9");
    expect(task.status).toBe("waiting_guidance");
    const messageCountBefore = task.messages.length;

    const resumed = await provideGuidance(task.id, undefined);

    expect(resumed.status).toBe("completed");
    expect(resumed.finalResponse).toBe("Fine, here's 7.");
    // No note given -> no extra user message beyond what was already there before continuing.
    expect(resumed.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(resumed.messages.length).toBe(messageCountBefore + 1); // + the new assistant reply
  });

  it("appends a trimmed note as a user message and it reaches the next agent call", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "nope", "arguments": []}', "Got it, using httpx instead."]),
    );
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));
    const task = await createTask("test-agent", "objective", "proj-10");

    const resumed = await provideGuidance(task.id, "  that tool isn't installed, try httpx instead  ");

    expect(resumed.messages.some((m) => m.role === "user" && m.content === "that tool isn't installed, try httpx instead")).toBe(
      true,
    );
    const lastCall = mockStreamAgentChat.mock.calls.at(-1);
    const sentMessages = (lastCall?.[0] as { messages: { role: string; content: string }[] }).messages;
    expect(sentMessages.some((m) => m.content === "that tool isn't installed, try httpx instead")).toBe(true);
  });

  it("a blank/whitespace-only note is treated the same as no note", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}', "ok"]));
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));
    const task = await createTask("test-agent", "objective", "proj-11");

    const resumed = await provideGuidance(task.id, "   ");

    expect(resumed.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("can request another tool call after being given guidance, landing back on waiting_confirmation", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}', '{"tool": "httpx", "arguments": []}']));
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));
    const task = await createTask("test-agent", "objective", "proj-12");

    const record = fixtureExecution({ toolId: "httpx", status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValueOnce(record);
    const resumed = await provideGuidance(task.id, "try httpx instead");

    expect(resumed.status).toBe("waiting_confirmation");
    expect(resumed.pendingExecutionId).toBe(record.id);
  });

  it("keeps using the task's model override when resuming from guidance", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}', "done"]));
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));
    const task = await createTask("test-agent", "objective", "proj-13", undefined, undefined, "override-model");

    await provideGuidance(task.id);

    const lastCall = mockStreamAgentChat.mock.calls.at(-1);
    expect(lastCall?.[0]).toEqual(expect.objectContaining({ model: "override-model" }));
  });

  it("stops at max_executions_reached once the cap is hit across repeated guidance rounds", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}']));
    mockRequestExecution.mockRejectedValue(new Error("Unknown tool"));

    let task = await createTask("test-agent", "objective", "proj-14");
    for (let i = 0; i < env.maxOrchestratorToolCalls + 1 && task.status === "waiting_guidance"; i++) {
      task = await provideGuidance(task.id);
    }

    expect(task.status).toBe("max_executions_reached");
    expect(task.toolCallCount).toBe(env.maxOrchestratorToolCalls);
  });

  it("reaches max_time_reached if the task's agent time cap has passed", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "nope", "arguments": []}']));
    mockRequestExecution.mockRejectedValueOnce(new Error("Unknown tool"));
    const task = await createTask("test-agent", "objective", "proj-15");
    task.activeMs = env.maxOrchestratorTaskTimeMs + 1000;

    const resumed = await provideGuidance(task.id);
    expect(resumed.status).toBe("max_time_reached");
  });
});

describe("continueTask", () => {
  it("throws TaskNotFoundError for an unknown id", async () => {
    await expect(continueTask("nope", "keep going")).rejects.toThrow(TaskNotFoundError);
  });

  it("throws InvalidTaskStateError when the task isn't completed", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-7");

    expect(task.status).toBe("waiting_confirmation");
    await expect(continueTask(task.id, "keep going")).rejects.toThrow(InvalidTaskStateError);
  });

  it("appends the follow-up as a user message and keeps advancing the same task", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["First answer.", "Second answer."]));
    const task = await createTask("test-agent", "objective", "proj-8");
    expect(task.status).toBe("completed");

    const continued = await continueTask(task.id, "and what about the other host?");

    expect(continued.id).toBe(task.id);
    expect(continued.status).toBe("completed");
    expect(continued.finalResponse).toBe("Second answer.");
    expect(continued.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "objective" },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "and what about the other host?" },
      { role: "assistant", content: "Second answer." },
    ]);
  });

  it("preserves toolExecutionIds/toolCallCount from before the continuation", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": []}', "Done.", "Also done."]),
    );
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-9");
    mockGetExecution.mockReturnValue({ ...record, status: "completed" });
    const resumed = await resumeTask(task.id);
    expect(resumed.status).toBe("completed");
    expect(resumed.toolCallCount).toBe(1);

    const continued = await continueTask(task.id, "one more thing");

    expect(continued.toolExecutionIds).toEqual(resumed.toolExecutionIds);
    expect(continued.toolCallCount).toBe(1);
  });

  it("can request another tool call after being continued", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["Done.", '{"tool": "bash", "arguments": []}']));
    const task = await createTask("test-agent", "objective", "proj-10");
    expect(task.status).toBe("completed");

    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const continued = await continueTask(task.id, "now run this");

    expect(continued.status).toBe("waiting_confirmation");
    expect(continued.pendingExecutionId).toBe(record.id);
  });

  it("still respects the task's accumulated agent time after a continuation", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["Done."]));
    const task = await createTask("test-agent", "objective", "proj-11");
    task.activeMs = env.maxOrchestratorTaskTimeMs + 1000;

    const continued = await continueTask(task.id, "keep going");
    expect(continued.status).toBe("max_time_reached");
  });
});

describe("cancelTask", () => {
  it("throws TaskNotFoundError for an unknown id", () => {
    expect(() => cancelTask("nope")).toThrow(TaskNotFoundError);
  });

  it("rejects (not cancels) a pending execution that never started running", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-7");
    mockGetExecution.mockReturnValue(record);

    const cancelled = cancelTask(task.id);

    // The execution never started running (no confirm yet), so there's no process to abort -
    // rejectExecution is the correct terminal state ("this tool call never happened"), not
    // cancelExecution, which only works on an execution with a registered AbortController.
    expect(mockRejectExecution).toHaveBeenCalledWith(record.id);
    expect(mockCancelExecution).not.toHaveBeenCalled();
    expect(cancelled.status).toBe("cancelled");
  });

  it("cancels (not rejects) an execution that's already running", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-7b");
    mockGetExecution.mockReturnValue({ ...record, status: "running" });

    const cancelled = cancelTask(task.id);

    expect(mockCancelExecution).toHaveBeenCalledWith(record.id);
    expect(mockRejectExecution).not.toHaveBeenCalled();
    expect(cancelled.status).toBe("cancelled");
  });

  it("still marks the task cancelled if rejectExecution/cancelExecution throws (already finished)", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-8");
    mockGetExecution.mockReturnValue(record);
    mockRejectExecution.mockImplementation(() => {
      throw new Error("already finished");
    });

    expect(cancelTask(task.id).status).toBe("cancelled");
  });

  it("refuses to cancel a task that already finished, rather than rewriting its outcome", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["Done."]));
    const task = await createTask("test-agent", "objective", "proj-8b");

    expect(() => cancelTask(task.id)).toThrow(InvalidTaskStateError);
    expect(task.status).toBe("completed");
  });

  it("fails a task whose model returned nothing instead of completing it with an empty answer", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["   "]));
    const task = await createTask("test-agent", "objective", "proj-8c");

    expect(task.status).toBe("failed");
    expect(task.error).toContain("empty response");
  });

  it("reports the cap it hit on max_executions_reached", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "bash", "arguments": []}']));
    const task = await createTask("test-agent", "objective", "proj-8d");
    task.toolCallCount = env.maxOrchestratorToolCalls;
    task.status = "completed";

    const continued = await continueTask(task.id, "again");

    expect(continued.status).toBe("max_executions_reached");
    expect(continued.error).toContain("MAX_ORCHESTRATOR_TOOL_CALLS");
  });

  it("settles a task as failed when a step throws something unexpected", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["Done."]));
    const task = await createTask("test-agent", "objective", "proj-8e");
    mockGetAgent.mockRejectedValueOnce(new Error("agent store exploded"));

    const continued = await continueTask(task.id, "again");

    expect(continued.status).toBe("failed");
    expect(continued.error).toContain("agent store exploded");
  });

  it("exposes the task through onCreated before its first generation settles", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockStreamAgentChat.mockImplementation(async function* () {
      await gate;
      yield { message: { role: "assistant", content: "Done." } } as never;
    });
    let createdId: string | undefined;

    const pending = createTask("test-agent", "objective", "proj-8f", undefined, undefined, undefined, (t) => {
      createdId = t.id;
    });
    await vi.waitFor(() => expect(createdId).toBeTruthy());
    release();

    expect((await pending).id).toBe(createdId);
  });

  it("aborts a generation that's still in flight when cancelTask arrives from a different caller, and never spawns a new execution afterward", async () => {
    // Simulates the exact race the fix closes: a cancel arriving on a different connection than
    // the one that created the task, while streamAgentChat is still awaiting a reply. Before the
    // fix, cancelTask only flipped the in-memory status - this still-running call had no way to
    // find out and would keep going, potentially reaching requestExecution below.
    const generationStarted = new Promise<void>((resolveStarted) => {
      mockStreamAgentChat.mockImplementation(async function* (_req, signal) {
        resolveStarted();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new RequestCancelledError()));
        });
        // Unreachable once aborted, but present so this stays a valid AsyncGenerator if it weren't.
        yield { model: "test-model", created_at: "", message: { role: "assistant", content: '{"tool": "bash", "arguments": []}' }, done: true };
      });
    });

    // createTask propagates RequestCancelledError as a rejection (same existing contract as a
    // same-connection cancel - see advance()'s catch) rather than resolving with a cancelled-status
    // task, so attach a no-op catch immediately to avoid an unhandled-rejection warning while the
    // assertions below run against the in-memory task object instead.
    const taskPromise = createTask("test-agent", "objective", "proj-cancel-race");
    taskPromise.catch(() => {});
    await generationStarted;

    const [inFlightTask] = listTasks("proj-cancel-race");
    expect(inFlightTask.status).toBe("running");

    const cancelledNow = cancelTask(inFlightTask.id);
    expect(cancelledNow.status).toBe("cancelled");

    await expect(taskPromise).rejects.toThrow(RequestCancelledError);
    expect(listTasks("proj-cancel-race")[0].status).toBe("cancelled");
    expect(mockRequestExecution).not.toHaveBeenCalled();
  });

  it("stays cancelled when the aborted generation fails with some other error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const generationStarted = new Promise<void>((resolveStarted) => {
      mockStreamAgentChat.mockImplementation(async function* (_req, signal) {
        resolveStarted();
        // The connection to Ollama drops as the abort lands, so the error isn't a RequestCancelledError.
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("fetch failed")));
        });
        yield undefined as never;
      });
    });

    const taskPromise = createTask("test-agent", "objective", "proj-cancel-race-other-error");
    await generationStarted;
    const [inFlightTask] = listTasks("proj-cancel-race-other-error");
    cancelTask(inFlightTask.id);
    const settled = await taskPromise;

    expect(settled.status).toBe("cancelled");
    expect(settled.error).toBeUndefined();
  });

  it("blocks a tool execution if the task was cancelled in the gap between the reply and requestExecution", async () => {
    // There's no await between streamAgentChat resolving and requestExecution being called for a
    // plain tool request, so the only way to land a cancel in that exact window is to trigger it
    // from inside the mocked reply itself - this exercises the explicit `signal?.aborted` check in
    // advance() directly, independent of the RequestCancelledError path covered above.
    mockStreamAgentChat.mockImplementation(async function* () {
      const [current] = listTasks("proj-cancel-race-2");
      cancelTask(current.id);
      yield {
        model: "test-model",
        created_at: "",
        message: { role: "assistant", content: '{"tool": "bash", "arguments": []}' },
        done: true,
      };
    });

    const task = await createTask("test-agent", "objective", "proj-cancel-race-2");

    expect(task.status).toBe("cancelled");
    expect(mockRequestExecution).not.toHaveBeenCalled();
  });

  it("rejects the execution and stays cancelled if the cancel lands while requestExecution itself is still in flight", async () => {
    // A narrower version of the race above: this time the cancel arrives *during* requestExecution
    // (simulating its own internal awaits, e.g. getMission()/persistExecutions() in
    // toolManager.ts) rather than before it's called - so the execution genuinely gets created.
    // Without the post-call signal check, advance() would overwrite the "cancelled" status
    // cancelTask() just set back to "waiting_confirmation" once requestExecution resolves.
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": []}']),
    );
    const record = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockImplementation(async () => {
      const [current] = listTasks("proj-cancel-race-3");
      cancelTask(current.id);
      return record;
    });
    mockGetExecution.mockReturnValue(record);

    const task = await createTask("test-agent", "objective", "proj-cancel-race-3");

    expect(task.status).toBe("cancelled");
    expect(task.pendingExecutionId).toBeUndefined();
    expect(mockRejectExecution).toHaveBeenCalledWith(record.id);
  });
});

describe("mission deletion purges tasks (ghost-record regression coverage)", () => {
  it("removes a deleted mission's tasks from listTasks/getTask", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));
    const task = await createTask("test-agent", "objective", "proj-purge-tasks-a");
    expect(getTask(task.id)).toBeDefined();

    purgeMission("proj-purge-tasks-a");

    expect(listTasks("proj-purge-tasks-a")).toEqual([]);
    expect(getTask(task.id)).toBeUndefined();
  });

  it("does not touch another mission's tasks", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(["no tool needed"]));
    const untouched = await createTask("test-agent", "objective", "proj-purge-tasks-untouched");
    await createTask("test-agent", "objective", "proj-purge-tasks-b");

    purgeMission("proj-purge-tasks-b");

    expect(getTask(untouched.id)).toBeDefined();
    expect(listTasks("proj-purge-tasks-untouched")).toHaveLength(1);
  });

  it("aborts a task whose generation is still in flight when its mission is deleted", async () => {
    // Same "createTask propagates RequestCancelledError as a rejection" contract as cancelTask's
    // own in-flight-abort test above, not a resolved cancelled-status task.
    const generationStarted = new Promise<void>((resolveStarted) => {
      mockStreamAgentChat.mockImplementation(async function* (_req, signal) {
        resolveStarted();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new RequestCancelledError()));
        });
        // Unreachable once aborted, but present so this stays a valid AsyncGenerator if it weren't.
        yield { model: "test-model", created_at: "", message: { role: "assistant", content: "" }, done: true };
      });
    });

    const taskPromise = createTask("test-agent", "objective", "proj-purge-tasks-running");
    taskPromise.catch(() => {});
    await generationStarted;
    const [inFlight] = listTasks("proj-purge-tasks-running");
    expect(inFlight.status).toBe("running");

    purgeMission("proj-purge-tasks-running");

    await expect(taskPromise).rejects.toThrow(RequestCancelledError);
    // Purged from the Map entirely (synchronously, inside the purge handler itself), not just
    // left there marked cancelled.
    expect(getTask(inFlight.id)).toBeUndefined();
  });
});

describe("parseToolRequest with imperfect local-model output", () => {
  it("coerces non-string argument values instead of treating the call as a final answer", () => {
    expect(parseToolRequest('{"tool": "nmap", "arguments": ["-p", 80, true]}')).toEqual({
      tool: "nmap",
      arguments: ["-p", "80", "true"],
    });
  });

  it("encodes an object argument, the usual miss on create_finding's JSON-string convention", () => {
    const parsed = parseToolRequest('{"tool": "create_finding", "arguments": [{"type": "port", "value": "80"}]}');
    expect(JSON.parse(parsed!.arguments[0])).toEqual({ type: "port", value: "80" });
  });

  it("defaults omitted arguments to an empty list", () => {
    expect(parseToolRequest('{"tool": "query_findings"}')).toEqual({ tool: "query_findings", arguments: [] });
  });

  it("takes the first call when a model emits several", () => {
    const reply = '{"tool": "dig", "arguments": ["a.example.com"]}\n{"tool": "dig", "arguments": ["b.example.com"]}';
    expect(parseToolRequest(reply)).toEqual({ tool: "dig", arguments: ["a.example.com"] });
  });

  it("skips unrelated JSON in prose before the real call, and ignores braces inside strings", () => {
    const reply = 'Config is {"a": 1}. Calling: {"tool": "bash", "arguments": ["-c", "echo \\"}\\" {"]}';
    expect(parseToolRequest(reply)).toEqual({ tool: "bash", arguments: ["-c", 'echo "}" {'] });
  });

  it("still treats plain prose, and JSON that isn't a tool call, as a final answer", () => {
    expect(parseToolRequest("Port 80 is open {see notes}.")).toBeUndefined();
    expect(parseToolRequest('{"summary": "done"}')).toBeUndefined();
    expect(parseToolRequest('{"tool": "x", "arguments": [null]}')).toBeUndefined();
  });

  it("returns every call in a reply, in order, without exact repeats", () => {
    const dig = (host: string) => `\`\`\`json\n{"tool": "dig", "arguments": ["${host}"]}\n\`\`\``;
    expect(parseToolRequests(`First ${dig("a.example.com")} then ${dig("b.example.com")} and ${dig("a.example.com")}`)).toEqual([
      { tool: "dig", arguments: ["a.example.com"] },
      { tool: "dig", arguments: ["b.example.com"] },
    ]);
  });

  it("doesn't read a tool result the model wrote itself as a request", () => {
    expect(parseToolRequest('<tool_response>\n{"tool":"upsert_asset","status":"completed","success":true,"exitCode":0}\n</tool_response>')).toBeUndefined();
    expect(parseToolRequest('{"tool":"nmap","stdout":"80/tcp open"}')).toBeUndefined();
  });
});

describe("replies with several tool calls", () => {
  const asset = (value: string) => `{"tool": "upsert_asset", "arguments": [${JSON.stringify(JSON.stringify({ type: "port", value }))}]}`;
  const bash = (script: string) => `{"tool": "bash", "arguments": ["-c", "${script}"]}`;

  it("runs them all in order before asking the model again", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator([`${asset("3000")}\n${asset("3001")}`, "Done."]));

    const task = await createTask("test-agent", "objective", "proj-multi-call");

    expect(task.status).toBe("completed");
    expect(task.finalResponse).toBe("Done.");
    expect(task.toolCallCount).toBe(2);
    expect(mockStreamAgentChat).toHaveBeenCalledTimes(2);
    expect(listAssets("proj-multi-call").map((a) => a.value).sort()).toEqual(["3000/tcp", "3001/tcp"]);
  });

  it("finishes instead of looping when the model re-sends a batch it already recorded", async () => {
    const batch = `${asset("4000")}\n${asset("4001")}`;
    mockStreamAgentChat.mockImplementation(repliesGenerator([batch, batch, batch, "never reached"]));

    const task = await createTask("test-agent", "objective", "proj-multi-repeat");

    expect(task.status).toBe("completed");
    expect(task.toolCallCount).toBe(2);
  });

  it("sends each queued real tool through its own approval", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator([`${bash("one")}\n${bash("two")}`, "Done."]));
    const first = fixtureExecution({ status: "pending_confirmation" });
    const second = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const task = await createTask("test-agent", "objective", "proj-multi-approval");
    expect(task.status).toBe("waiting_confirmation");
    expect(task.pendingExecutionId).toBe(first.id);

    mockGetExecution.mockReturnValue({ ...first, status: "completed" });
    const resumed = await resumeTask(task.id);

    expect(resumed.status).toBe("waiting_confirmation");
    expect(resumed.pendingExecutionId).toBe(second.id);
    expect(mockStreamAgentChat).toHaveBeenCalledTimes(1);
  });

  it("drops the rest of the batch when a human rejects one", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator([`${bash("one")}\n${bash("two")}`, "Skipping those."]));
    const first = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(first);

    const task = await createTask("test-agent", "objective", "proj-multi-reject");
    mockGetExecution.mockReturnValue({ ...first, status: "rejected" });
    const resumed = await resumeTask(task.id);

    expect(resumed.status).toBe("completed");
    expect(mockRequestExecution).toHaveBeenCalledTimes(1);
  });

  it("drops the rest of the batch when a human steers a failed run", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator([`${bash("one")}\n${bash("two")}`, "Trying something else."]));
    const first = fixtureExecution({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(first);

    const task = await createTask("test-agent", "objective", "proj-multi-guidance");
    mockGetExecution.mockReturnValue({ ...first, status: "failed" });
    const paused = await resumeTask(task.id);
    expect(paused.status).toBe("waiting_guidance");

    const steered = await provideGuidance(task.id, "use dig instead");

    expect(steered.status).toBe("completed");
    expect(mockRequestExecution).toHaveBeenCalledTimes(1);
  });

  it("ends the task, keeping its work, when a model cycles through recording calls that keep failing", async () => {
    const bad = (value: string) => `{"tool": "upsert_asset", "arguments": [${JSON.stringify(JSON.stringify({ type: "file", value }))}]}`;
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([asset("5000"), bad("admin"), bad("robots.txt"), bad("admin"), bad("robots.txt"), bad("admin"), "never reached"]),
    );

    const task = await createTask("test-agent", "objective", "proj-stuck-recording");

    expect(task.status).toBe("completed");
    expect(task.finalResponse).toContain("Stopped after repeated failed upsert_asset calls");
    expect(task.toolCallCount).toBe(5);
    expect(listAssets("proj-stuck-recording").map((a) => a.value)).toEqual(["5000/tcp"]);
  });

  it("accepts a bare number as an asset's value", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "upsert_asset", "arguments": ["{\\"type\\":\\"port\\",\\"value\\":6000}"]}', "Done."]),
    );

    await createTask("test-agent", "objective", "proj-numeric-value");

    expect(listAssets("proj-numeric-value").map((a) => a.value)).toEqual(["6000/tcp"]);
  });

  it("corrects a model that writes a tool's result itself instead of treating it as the answer", async () => {
    const fabricated = '<tool_response>\n{"tool":"upsert_asset","status":"completed","success":true,"exitCode":0}\n</tool_response>';
    mockStreamAgentChat.mockImplementation(repliesGenerator([fabricated, "Done."]));

    const task = await createTask("test-agent", "objective", "proj-fabricated");

    expect(task.status).toBe("completed");
    expect(task.finalResponse).toBe("Done.");
    expect(task.toolCallCount).toBe(1);
    expect(task.messages.find((m) => m.role === "tool")?.content).toContain("nothing ran");
  });

  it("stops a model that keeps fabricating results at the tool-call cap", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['<tool_response>{"tool":"x","success":true}</tool_response>']));

    const task = await createTask("test-agent", "objective", "proj-fabricated-loop");

    expect(task.status).toBe("max_executions_reached");
  });
});

describe("pseudo-tool JSON arguments and self-validation", () => {
  it("reports a non-object JSON argument back to the agent instead of crashing the task", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "create_finding", "arguments": ["null"]}', "Giving up."]),
    );
    const task = await createTask("test-agent", "objective", "proj-json");

    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(JSON.parse(toolMessage!.content).message).toContain("must be a JSON object");
  });

  it("refuses to let an agent validate a finding it created itself", async () => {
    const own = await createFinding("proj-self", {
      type: "potential_vulnerability",
      severity: "high",
      title: "t",
      description: "d",
      target: "example.com",
      value: "v",
      tool: "vulnerability-validator",
    });
    own.source = "agent";
    const args = JSON.stringify({ findingId: own.id, verdict: "confirmed", notes: "trust me" }).replaceAll('"', '\\"');
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([`{"tool": "validate_finding", "arguments": ["${args}"]}`, "Okay."]),
    );

    const task = await createTask("vulnerability-validator", "objective", "proj-self");

    expect(JSON.parse(task.messages.find((m) => m.role === "tool")!.content).message).toContain("created itself");
    expect(own.status).toBe("potential");
  });
});

describe("persistence", () => {
  it("writes the transcript after each step, not only when the run ends", async () => {
    mockGetRagStatus.mockReturnValue({ indexedAt: Date.now(), fileCount: 1, chunkCount: 1, embeddingModel: "e", workspaceRoot: "/w" });
    mockSearchKnowledgeBase.mockResolvedValue([]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let call = 0;
    mockStreamAgentChat.mockImplementation(async function* (): AsyncGenerator<ChatResponseChunk> {
      call++;
      if (call === 1) {
        yield { model: "m", created_at: "", message: { role: "assistant", content: '{"tool": "search_knowledge_base", "arguments": ["q"]}' }, done: true };
        return;
      }
      await held; // the second generation hangs - a crash here used to lose the whole run
      yield { model: "m", created_at: "", message: { role: "assistant", content: "Done." }, done: true };
    });
    vi.mocked(writeMissionJson).mockClear();

    const running = createTask("test-agent", "look something up", "proj-persist-1");
    await vi.waitFor(
      () => {
        const written = vi.mocked(writeMissionJson).mock.calls.map((c) => c[2] as { messages: { role: string }[] }[]);
        expect(written.some((tasks) => tasks.some((t) => t.messages.some((m) => m.role === "tool")))).toBe(true);
      },
      { timeout: 2000 },
    );
    expect(call).toBe(2);
    release();
    expect((await running).status).toBe("completed");
  });
});

describe("time cap during a generation", () => {
  it("stops a generation that runs past the task's time budget", async () => {
    const original = env.maxOrchestratorTaskTimeMs;
    env.maxOrchestratorTaskTimeMs = 80;
    try {
      mockStreamAgentChat.mockImplementation(async function* (_req, signal): AsyncGenerator<ChatResponseChunk> {
        yield { model: "m", created_at: "", message: { role: "assistant", content: "thinking…" }, done: false };
        // Never finishes on its own - like a model rambling forever. Only the abort ends it.
        await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new RequestCancelledError())));
      });

      const task = await createTask("test-agent", "never ends", "proj-timecap-1");

      expect(task.status).toBe("max_time_reached");
      expect(task.error).toMatch(/MAX_ORCHESTRATOR_TASK_TIME_MS/);
    } finally {
      env.maxOrchestratorTaskTimeMs = original;
    }
  });
});

describe("repeat of a rejected request", () => {
  it("refuses an exact repeat without a new approval, then pauses on a second one", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        '{"tool": "bash", "arguments": ["rm -rf x"]}',
        '{"tool": "bash", "arguments": ["rm -rf x"]}',
        '{"tool": "bash", "arguments": ["rm -rf x"]}',
      ]),
    );
    const record = fixtureExecution({ toolId: "bash", arguments: ["rm -rf x"], status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-repeat-1");
    mockRequestExecution.mockClear();

    mockGetExecution.mockReturnValue({ ...record, status: "rejected" });
    const resumed = await resumeTask(task.id);

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(resumed.status).toBe("waiting_guidance");
    const refusals = resumed.messages.filter((m) => m.role === "tool" && m.content.includes("already rejected"));
    expect(refusals).toHaveLength(2);
  });

  it("still asks for a different command after a rejection", async () => {
    mockStreamAgentChat.mockImplementation(
      repliesGenerator(['{"tool": "bash", "arguments": ["rm -rf x"]}', '{"tool": "bash", "arguments": ["ls"]}']),
    );
    const record = fixtureExecution({ toolId: "bash", arguments: ["rm -rf x"], status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-repeat-2");
    mockRequestExecution.mockClear();
    mockRequestExecution.mockResolvedValue(fixtureExecution({ id: randomUUID(), toolId: "bash", arguments: ["ls"] }));

    mockGetExecution.mockReturnValue({ ...record, status: "rejected" });
    const resumed = await resumeTask(task.id);

    expect(mockRequestExecution).toHaveBeenCalledTimes(1);
    expect(resumed.status).toBe("waiting_confirmation");
  });
});

describe("repeat of a fetch in the same task", () => {
  const URL_ARGS = ["http://127.0.0.2:8080/admin/"];
  const page = (overrides: Partial<ExecutionRecord> = {}) =>
    fixtureExecution({
      toolId: "http_request",
      arguments: URL_ARGS,
      result: { ...fixtureExecution().result!, stdout: "HTTP/1.1 200 OK\n\n<h1>Admin</h1>" },
      ...overrides,
    });

  it("gives the earlier output back once, then a reminder, without a new approval", async () => {
    const call = JSON.stringify({ tool: "http_request", arguments: URL_ARGS });
    mockStreamAgentChat.mockImplementation(repliesGenerator([call, call, call, "The admin page is open."]));
    const record = page({ status: "pending_confirmation" });
    mockRequestExecution.mockResolvedValue(record);
    const task = await createTask("test-agent", "objective", "proj-fetch-1");
    mockRequestExecution.mockClear();

    mockGetExecution.mockImplementation((id) => (id === record.id ? { ...record, status: "completed" } : undefined));
    const resumed = await resumeTask(task.id);

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(resumed.status).toBe("completed");
    const repeats = resumed.messages.filter((m) => m.role === "tool" && m.content.includes("repeatOfFetch")).map((m) => JSON.parse(m.content));
    expect(repeats).toHaveLength(2);
    expect(repeats[0]).toMatchObject({ executionId: record.id, stdout: expect.stringContaining("<h1>Admin</h1>") });
    expect(repeats[1].stdout).toBe("");
    expect(repeats[1].note).toMatch(/not fetched again/);
  });

  it("matches a tool-server fetch by its <server>.<tool> id", () => {
    const done = page({ toolId: "tools.http_request", mcp: { serverId: "tools", toolName: "http_request" } });
    const task = { toolExecutionIds: [done.id] } as OrchestratorTask;
    mockGetExecution.mockImplementation((id) => (id === done.id ? done : undefined));
    mockGetMcpTool.mockImplementation((id) =>
      id === "tools.http_request"
        ? { id, serverId: "tools", toolName: "http_request", description: "", enabled: true, requiresApproval: false }
        : undefined,
    );

    expect(findSameTaskFetch(task, "tools.http_request", URL_ARGS)?.id).toBe(done.id);
  });

  it("only matches a successful read-only request in this task", () => {
    const done = page();
    const failed = page({ id: randomUUID(), arguments: ["http://127.0.0.2:8080/slow"], result: { ...done.result!, success: false, timedOut: true } });
    const post = page({ id: randomUUID(), arguments: ["-X", "POST", "-d", "a=1", "http://127.0.0.2:8080/login"] });
    const task = { toolExecutionIds: [done.id, failed.id, post.id] } as OrchestratorTask;
    mockGetExecution.mockImplementation((id) => [done, failed, post].find((e) => e.id === id));

    expect(findSameTaskFetch(task, "http_request", URL_ARGS)?.id).toBe(done.id);
    expect(findSameTaskFetch(task, "http_request", ["http://127.0.0.2:8080/other"])).toBeUndefined();
    expect(findSameTaskFetch(task, "http_request", failed.arguments)).toBeUndefined();
    expect(findSameTaskFetch(task, "http_request", post.arguments)).toBeUndefined();
    expect(findSameTaskFetch(task, "bash", URL_ARGS)).toBeUndefined();
    for (const args of [["-XPUT", "u"], ["--request=DELETE", "u"], ["--json", "{}", "u"], ["-F", "f=@x", "u"]]) {
      const e = page({ id: randomUUID(), arguments: args });
      mockGetExecution.mockReturnValue(e);
      expect(findSameTaskFetch({ toolExecutionIds: [e.id] } as OrchestratorTask, "http_request", args)).toBeUndefined();
    }
    const head = page({ id: randomUUID(), arguments: ["-X", "HEAD", "u"] });
    mockGetExecution.mockReturnValue(head);
    expect(findSameTaskFetch({ toolExecutionIds: [head.id] } as OrchestratorTask, "http_request", head.arguments)?.id).toBe(head.id);
  });
});

describe("repeat of a command that already ran in the mission", () => {
  const NMAP_ARGS = ["-sV", "--top-ports", "1000", "127.0.0.1"];
  const nmapRun = (overrides: Partial<ExecutionRecord> = {}) =>
    fixtureExecution({
      toolId: "tools.nmap",
      mcp: { serverId: "tools", toolName: "nmap" },
      arguments: NMAP_ARGS,
      missionId: "proj-reuse",
      finishedAt: Date.now() - 60_000,
      result: {
        stdout: "3001/tcp open http Node.js Express framework\n",
        stderr: "",
        exitCode: 0,
        executionTimeMs: 900,
        success: true,
        timedOut: false,
        cancelled: false,
        truncated: false,
      },
      ...overrides,
    });

  afterEach(() => mockListExecutions.mockReturnValue([]));

  it("answers an identical request with the recorded output instead of a new approval", async () => {
    const earlier = nmapRun();
    mockListExecutions.mockReturnValue([earlier]);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([JSON.stringify({ tool: "tools.nmap", arguments: NMAP_ARGS }), "Port 3001 is open."]),
    );

    const task = await createTask("test-agent", "objective", "proj-reuse");

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("completed");
    expect(task.reusedExecutionIds).toEqual([earlier.id]);
    const result = JSON.parse(task.messages.find((m) => m.role === "tool")!.content);
    expect(result).toMatchObject({ tool: "tools.nmap", reused: true, executionId: earlier.id, success: true });
    expect(result.stdout).toContain("3001/tcp open");
  });

  it("sends the output once - a second identical request gets a short reminder", async () => {
    mockListExecutions.mockReturnValue([nmapRun()]);
    const call = JSON.stringify({ tool: "tools.nmap", arguments: NMAP_ARGS });
    mockStreamAgentChat.mockImplementation(repliesGenerator([call, call, "Done."]));

    const task = await createTask("test-agent", "objective", "proj-reuse");

    const results = task.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
    expect(results).toHaveLength(2);
    expect(results[0].stdout).toContain("3001/tcp open");
    expect(results[1].stdout).toBe("");
    expect(results[1].note).toMatch(/already have this output/);
    expect(task.reusedExecutionIds).toHaveLength(1);
  });

  it("still asks a human for a narrower command", async () => {
    mockListExecutions.mockReturnValue([nmapRun()]);
    const narrow = ["-sV", "-p", "3001", "127.0.0.1"];
    mockRequestExecution.mockResolvedValue(fixtureExecution({ toolId: "tools.nmap", arguments: narrow, status: "pending_confirmation" }));
    mockStreamAgentChat.mockImplementation(repliesGenerator([JSON.stringify({ tool: "tools.nmap", arguments: narrow })]));

    const task = await createTask("test-agent", "objective", "proj-reuse");

    expect(mockRequestExecution).toHaveBeenCalledTimes(1);
    expect(task.status).toBe("waiting_confirmation");
    expect(task.reusedExecutionIds).toBeUndefined();
  });

  it("doesn't reuse a failed or stale run, another mission's run, or a tool whose output can change", () => {
    const now = Date.now();
    mockListExecutions.mockReturnValue([nmapRun({ status: "failed" })]);
    expect(findReusableRun("proj-reuse", "tools.nmap", NMAP_ARGS, now)).toBeUndefined();

    mockListExecutions.mockReturnValue([nmapRun({ finishedAt: now - 25 * 60 * 60 * 1000 })]);
    expect(findReusableRun("proj-reuse", "tools.nmap", NMAP_ARGS, now)).toBeUndefined();

    const curl = fixtureExecution({ toolId: "tools.curl", mcp: { serverId: "tools", toolName: "curl" }, arguments: ["-s", "u"], finishedAt: now });
    mockListExecutions.mockReturnValue([curl]);
    expect(findReusableRun("proj-reuse", "tools.curl", ["-s", "u"], now)).toBeUndefined();

    // A run from before every tool ran on a tool server has no server - it never stands in.
    mockListExecutions.mockReturnValue([nmapRun({ toolId: "nmap", mcp: undefined })]);
    expect(findReusableRun("proj-reuse", "nmap", NMAP_ARGS, now)).toBeUndefined();

    // listExecutions is per mission - another mission's identical run is never offered.
    mockListExecutions.mockReturnValue([]);
    expect(findReusableRun("proj-other", "tools.nmap", NMAP_ARGS, now)).toBeUndefined();
    expect(mockListExecutions).toHaveBeenLastCalledWith("proj-other");
  });

  it("reuses an MCP scanner's run for the identical request to the same server", async () => {
    const earlier = nmapRun({ toolId: "tools.nmap", mcp: { serverId: "tools", toolName: "nmap" } });
    mockListExecutions.mockReturnValue([earlier]);
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([JSON.stringify({ tool: "tools.nmap", arguments: NMAP_ARGS }), "Port 3001 is open."]),
    );

    const task = await createTask("test-agent", "objective", "proj-reuse");

    expect(mockRequestExecution).not.toHaveBeenCalled();
    expect(task.reusedExecutionIds).toEqual([earlier.id]);
    const result = JSON.parse(task.messages.find((m) => m.role === "tool")!.content);
    expect(result).toMatchObject({ tool: "tools.nmap", reused: true, executionId: earlier.id });
  });

  it("never lets two servers' runs stand in for each other", () => {
    const kali = nmapRun();
    const other = nmapRun({ toolId: "edge.nmap", mcp: { serverId: "edge", toolName: "nmap" } });

    mockListExecutions.mockReturnValue([kali, other]);
    expect(findReusableRun("proj-reuse", "tools.nmap", NMAP_ARGS)?.id).toBe(kali.id);
    expect(findReusableRun("proj-reuse", "edge.nmap", NMAP_ARGS)?.id).toBe(other.id);

    mockListExecutions.mockReturnValue([other]);
    expect(findReusableRun("proj-reuse", "tools.nmap", NMAP_ARGS)).toBeUndefined();
  });

  it("reuses the tool server's read-only scanners, but never a run that sends attack payloads", () => {
    const now = Date.now();
    const run = (toolName: string) =>
      fixtureExecution({ toolId: `tools.${toolName}`, arguments: ["x"], mcp: { serverId: "tools", toolName }, finishedAt: now });
    mockListExecutions.mockReturnValue([run("sslscan"), run("sqlmap"), run("dalfox")]);
    expect(findReusableRun("proj-reuse", "tools.sslscan", ["x"], now)).toBeDefined();
    expect(findReusableRun("proj-reuse", "tools.sqlmap", ["x"], now)).toBeUndefined();
    expect(findReusableRun("proj-reuse", "tools.dalfox", ["x"], now)).toBeUndefined();
  });

  it("doesn't reuse an MCP tool that isn't a read-only scanner", () => {
    const run = fixtureExecution({
      toolId: "tools.run_script",
      mcp: { serverId: "tools", toolName: "run_script" },
      arguments: ["x"],
      finishedAt: Date.now(),
    });
    mockListExecutions.mockReturnValue([run]);
    expect(findReusableRun("proj-reuse", "tools.run_script", ["x"])).toBeUndefined();
  });

  it("picks the newest identical successful run", () => {
    const older = nmapRun({ finishedAt: Date.now() - 3_600_000 });
    const newer = nmapRun({ finishedAt: Date.now() - 60_000 });
    mockListExecutions.mockReturnValue([older, newer]);
    expect(findReusableRun("proj-reuse", "tools.nmap", NMAP_ARGS)?.id).toBe(newer.id);
  });

  it("lets the validator's verdict rest on the reused run", async () => {
    const missionId = "proj-reuse-verdict";
    const earlier = nmapRun({ missionId });
    mockListExecutions.mockReturnValue([earlier]);
    mockGetExecution.mockImplementation((id) => (id === earlier.id ? earlier : undefined));
    const finding = await createFinding(missionId, {
      type: "port",
      severity: "info",
      title: "Port 3001/tcp open",
      description: "From nmap.",
      target: "127.0.0.1",
      value: "3001/tcp",
    });
    const verdict = JSON.stringify({ findingId: finding.id, verdict: "confirmed", notes: "nmap shows 3001/tcp open." });
    mockStreamAgentChat.mockImplementation(
      repliesGenerator([
        JSON.stringify({ tool: "tools.nmap", arguments: NMAP_ARGS }),
        `{"tool": "validate_finding", "arguments": [${JSON.stringify(verdict)}]}`,
        "Validated.",
      ]),
    );

    const task = await createTask("vulnerability-validator", "validate", missionId);

    expect(task.status).toBe("completed");
    const [updated] = getMissionFindings(missionId);
    expect(updated.status).toBe("confirmed");
    expect(updated.validationExecutionIds).toEqual([earlier.id]);
  });
});

describe("tools that run without asking", () => {
  const mcp = (toolName: string, requiresApproval: boolean) => ({
    id: `tools.${toolName}`,
    serverId: "tools",
    toolName,
    description: "",
    enabled: true,
    requiresApproval,
  });

  it("runs a tool that doesn't need approval and continues with its output", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["example.com"]}', "Done."]));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "tools.dig", arguments: ["example.com"] });
    mockRequestExecution.mockResolvedValue(record);
    const finished = fixtureExecution({ ...record, status: "completed", result: { ...record.result!, stdout: "93.184.216.34\n" } });
    mockConfirmExecution.mockResolvedValue(finished);
    mockGetExecution.mockReturnValue(finished);

    const task = await createTask("test-agent", "objective", "proj-auto-1");

    expect(mockConfirmExecution).toHaveBeenCalledWith(record.id, undefined, { refuseScopeWarning: true });
    expect(task.status).toBe("completed");
    const toolMessage = task.messages.find((m) => m.role === "tool");
    expect(toolMessage && JSON.parse(toolMessage.content).stdout).toContain("93.184.216.34");
    expect(mockLogActivity).toHaveBeenCalledWith(
      "proj-auto-1",
      "tool_auto_approved",
      expect.stringContaining("tools.dig"),
      expect.objectContaining({ executionId: record.id, tool: "tools.dig" }),
    );
  });

  it("still asks for a tool that needs approval", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.nmap", "arguments": ["example.com"]}']));
    mockGetMcpTool.mockReturnValue(mcp("nmap", true));
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "tools.nmap", arguments: ["example.com"] });
    mockRequestExecution.mockResolvedValue(record);

    const task = await createTask("test-agent", "objective", "proj-auto-2");

    expect(task.status).toBe("waiting_confirmation");
    expect(mockConfirmExecution).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("refuses an out-of-scope request for a tool that runs without asking", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["other.org"]}']));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    mockRequestExecution.mockRejectedValue(new Error("Target(s) outside mission scope: other.org"));

    const task = await createTask("test-agent", "objective", "proj-auto-3");

    expect(mockConfirmExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("waiting_guidance");
    expect(task.messages.at(-1)?.content).toContain("outside mission scope");
  });

  it("leaves an auto-approved run for a human when it can't start", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["example.com"]}']));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "tools.dig", arguments: ["example.com"] });
    mockRequestExecution.mockResolvedValue(record);
    mockConfirmExecution.mockRejectedValue(new Error("Too many executions running"));

    const task = await createTask("test-agent", "objective", "proj-auto-4");

    expect(task.status).toBe("waiting_confirmation");
    expect(task.pendingExecutionId).toBe(record.id);
  });

  it("cancelling a task cancels its running auto-approved run", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["example.com"]}', "Done."]));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "tools.dig", arguments: ["example.com"] });
    mockRequestExecution.mockResolvedValue(record);
    let finish!: (r: ExecutionRecord) => void;
    mockConfirmExecution.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    mockGetExecution.mockReturnValue({ ...record, status: "running" });
    let created: OrchestratorTask | undefined;

    const running = createTask("test-agent", "objective", "proj-auto-5", undefined, undefined, undefined, (t) => (created = t));
    await vi.waitFor(() => expect(mockConfirmExecution).toHaveBeenCalled());
    cancelTask(created!.id);
    finish({ ...record, status: "cancelled" });
    const task = await running;

    expect(mockCancelExecution).toHaveBeenCalledWith(record.id);
    expect(task.status).toBe("cancelled");
  });

  it("counts a chain of runs without asking toward the task's time cap", async () => {
    const original = env.maxOrchestratorTaskTimeMs;
    env.maxOrchestratorTaskTimeMs = 100;
    try {
      let call = 0;
      mockStreamAgentChat.mockImplementation(async function* (): AsyncGenerator<ChatResponseChunk> {
        call++;
        await new Promise((resolve) => setTimeout(resolve, 40));
        yield { model: "m", created_at: "", message: { role: "assistant", content: `{"tool": "tools.dig", "arguments": ["host${call}.example.com"]}` }, done: true };
      });
      mockGetMcpTool.mockReturnValue(mcp("dig", false));
      mockRequestExecution.mockImplementation(async (body) => fixtureExecution({ status: "pending_confirmation", toolId: body.tool, arguments: body.arguments }));
      mockConfirmExecution.mockImplementation(async (id) => fixtureExecution({ id, status: "completed", toolId: "tools.dig" }));
      mockGetExecution.mockImplementation((id) => fixtureExecution({ id, status: "completed", toolId: "tools.dig" }));

      const task = await createTask("test-agent", "objective", "proj-auto-6");

      expect(task.status).toBe("max_time_reached");
      expect(call).toBeLessThan(6);
    } finally {
      env.maxOrchestratorTaskTimeMs = original;
    }
  });

  it("leaves a request with a scope warning for a human", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["example.com"]}']));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    const record = fixtureExecution({
      status: "pending_confirmation",
      toolId: "tools.dig",
      scopeWarning: "Mission scope could not be checked - the mission record could not be loaded.",
    });
    mockRequestExecution.mockResolvedValue(record);

    const task = await createTask("test-agent", "objective", "proj-auto-7");

    expect(mockConfirmExecution).not.toHaveBeenCalled();
    expect(task.status).toBe("waiting_confirmation");
  });

  it("asks confirm to refuse a run whose scope check only warns", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["example.com"]}', "Done."]));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    const record = fixtureExecution({ status: "pending_confirmation", toolId: "tools.dig" });
    mockRequestExecution.mockResolvedValue(record);
    mockConfirmExecution.mockResolvedValue({ ...record, status: "completed" });
    mockGetExecution.mockReturnValue({ ...record, status: "completed" });

    await createTask("test-agent", "objective", "proj-auto-8");

    expect(mockConfirmExecution).toHaveBeenCalledWith(record.id, undefined, { refuseScopeWarning: true });
  });

  it("logs a run without asking only once it has started", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.dig", "arguments": ["example.com"]}']));
    mockGetMcpTool.mockReturnValue(mcp("dig", false));
    mockRequestExecution.mockResolvedValue(fixtureExecution({ status: "pending_confirmation", toolId: "tools.dig" }));
    mockConfirmExecution.mockRejectedValue(new Error("Too many executions running"));

    await createTask("test-agent", "objective", "proj-auto-9");

    expect(mockLogActivity).not.toHaveBeenCalled();
  });
});

describe("tools.write_file", () => {
  it("turns a two-element tools.write_file call into path plus content", async () => {
    mockStreamAgentChat.mockImplementation(repliesGenerator(['{"tool": "tools.write_file", "arguments": ["notes/a.txt", "hello"]}']));
    mockGetMcpTool.mockReturnValue({ id: "tools.write_file", serverId: "tools", toolName: "write_file", description: "", enabled: true, requiresApproval: true });
    mockRequestExecution.mockResolvedValue(fixtureExecution({ status: "pending_confirmation", toolId: "tools.write_file" }));

    await createTask("test-agent", "objective", "proj-write-1");

    expect(mockRequestExecution).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "tools.write_file", arguments: ["notes/a.txt"], stdin: "hello" }),
    );
  });
});

describe("rejectPendingRequests", () => {
  it("rejects a request still awaiting approval, even on a task that already finished", async () => {
    const missionId = randomUUID();
    const pendingId = randomUUID();
    const doneId = randomUUID();
    const task = {
      id: randomUUID(), missionId, agentId: "recon-agent", objective: "o", status: "failed", messages: [],
      toolExecutionIds: [doneId, pendingId], toolCallCount: 2, createdAt: 1, updatedAt: 1,
    } as unknown as OrchestratorTask;
    vi.mocked(listMissionIds).mockResolvedValueOnce([missionId]);
    vi.mocked(readMissionJson).mockResolvedValueOnce([task]);
    await loadTasksFromDisk();
    mockGetExecution.mockImplementation((id) =>
      ({ id, status: id === pendingId ? "pending_confirmation" : "completed" }) as ExecutionRecord,
    );

    rejectPendingRequests(task.id);

    expect(mockRejectExecution).toHaveBeenCalledTimes(1);
    expect(mockRejectExecution).toHaveBeenCalledWith(pendingId);
  });

  it("does nothing for an unknown task", () => {
    expect(() => rejectPendingRequests(randomUUID())).not.toThrow();
    expect(mockRejectExecution).not.toHaveBeenCalled();
  });
});

