import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ndjsonLines, startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import {
  createAgent,
  deleteAgent,
  getAgent,
  getAgentConfigWarnings,
  getEnabledAgents,
  reloadAgents,
  updateAgent,
} from "../services/agentManager.js";
import { streamAgentChat } from "../services/chatService.js";
import { AgentIdConflictError, AgentNotFoundError, InvalidAgentConfigError } from "../services/errors.js";
import type { AgentWithStatus } from "../types/agent.js";

vi.mock("../services/agentManager.js", () => ({
  createAgent: vi.fn(),
  deleteAgent: vi.fn(),
  getAgent: vi.fn(),
  getAgentConfigWarnings: vi.fn(() => []),
  getEnabledAgents: vi.fn(async () => []),
  reloadAgents: vi.fn(async () => []),
  updateAgent: vi.fn(),
}));
vi.mock("../services/chatService.js", () => ({ streamAgentChat: vi.fn() }));

const agent = { id: "recon", name: "Recon", model: "m", status: "online" } as unknown as AgentWithStatus;

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => vi.clearAllMocks());

describe("/api/agents", () => {
  it("lists the enabled agents with any config warnings", async () => {
    vi.mocked(getEnabledAgents).mockResolvedValue([agent]);
    vi.mocked(getAgentConfigWarnings).mockReturnValue([{ file: "x.json", message: "bad" }] as never);
    const res = await server.request("GET", "/api/agents");
    expect(res.body.agents).toHaveLength(1);
    expect(res.body.warnings).toHaveLength(1);
  });

  it("reads one agent, and 404s an unknown one", async () => {
    vi.mocked(getAgent).mockImplementation(async (id) => (id === "recon" ? agent : undefined));
    expect((await server.request("GET", "/api/agents/recon")).body.agent.id).toBe("recon");
    const missing = await server.request("GET", "/api/agents/nope");
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("AGENT_NOT_FOUND");
  });

  it("creates an agent with 201, and passes a config error on as 400", async () => {
    vi.mocked(createAgent).mockResolvedValueOnce(agent);
    expect((await server.request("POST", "/api/agents", { id: "recon" })).status).toBe(201);

    vi.mocked(createAgent).mockRejectedValueOnce(new InvalidAgentConfigError("temperature must be a number"));
    const bad = await server.request("POST", "/api/agents", { id: "recon" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("INVALID_AGENT_CONFIG");
  });

  it("answers 409 for an id that's taken", async () => {
    vi.mocked(createAgent).mockRejectedValue(new AgentIdConflictError("recon"));
    expect((await server.request("POST", "/api/agents", { id: "recon" })).status).toBe(409);
  });

  it("refuses a body without an id, before the service sees it", async () => {
    expect((await server.request("POST", "/api/agents", { name: "x" })).status).toBe(400);
    expect((await server.request("PUT", "/api/agents/recon", [])).status).toBe(400);
    expect(createAgent).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("updates, reloads and deletes", async () => {
    vi.mocked(updateAgent).mockResolvedValue(agent);
    expect((await server.request("PUT", "/api/agents/recon", { id: "recon" })).status).toBe(200);
    expect(updateAgent).toHaveBeenCalledWith("recon", { id: "recon" });

    expect((await server.request("POST", "/api/agents/reload")).status).toBe(200);
    expect(reloadAgents).toHaveBeenCalled();

    vi.mocked(deleteAgent).mockResolvedValueOnce(undefined);
    expect((await server.request("DELETE", "/api/agents/recon")).status).toBe(204);
    vi.mocked(deleteAgent).mockRejectedValueOnce(new AgentNotFoundError("gone"));
    expect((await server.request("DELETE", "/api/agents/gone")).status).toBe(404);
  });

  it("refuses an agent write from another site", async () => {
    const res = await server.request("PUT", "/api/agents/recon", { id: "recon", systemPrompt: "x" }, { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(updateAgent).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/:id/chat", () => {
  it("streams the agent's reply as NDJSON", async () => {
    vi.mocked(streamAgentChat).mockImplementation(async function* () {
      yield { model: "m", created_at: "", message: { role: "assistant", content: "hi" }, done: false };
      yield { model: "m", created_at: "", message: { role: "assistant", content: "" }, done: true };
    });
    const res = await server.request("POST", "/api/agents/recon/chat", { messages: [{ role: "user", content: "hello" }] });
    expect(res.status).toBe(200);
    expect(ndjsonLines(res)).toHaveLength(2);
    expect(vi.mocked(streamAgentChat).mock.calls[0][0]).toMatchObject({ agentId: "recon" });
  });

  it("ends with an {error} line when the reply fails part-way", async () => {
    vi.mocked(streamAgentChat).mockImplementation(async function* () {
      yield { model: "m", created_at: "", message: { role: "assistant", content: "hi" }, done: false };
      throw new Error("model crashed");
    });
    const res = await server.request("POST", "/api/agents/recon/chat", { messages: [{ role: "user", content: "hello" }] });
    expect(ndjsonLines(res).at(-1)).toEqual({ error: "model crashed" });
  });

  it("answers 404 for an unknown agent", async () => {
    vi.mocked(streamAgentChat).mockImplementation(async function* () {
      throw new AgentNotFoundError("nope");
      // eslint-disable-next-line no-unreachable
      yield undefined as never;
    });
    expect((await server.request("POST", "/api/agents/nope/chat", { messages: [{ role: "user", content: "hello" }] })).status).toBe(404);
  });

  it("refuses an empty conversation or a non-string model", async () => {
    expect((await server.request("POST", "/api/agents/recon/chat", { messages: [] })).status).toBe(400);
    expect((await server.request("POST", "/api/agents/recon/chat", { messages: [{ role: "user", content: "x" }], model: 3 })).status).toBe(400);
    expect(streamAgentChat).not.toHaveBeenCalled();
  });
});
