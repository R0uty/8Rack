import { beforeEach, describe, expect, it, vi } from "vitest";
import { listModels } from "./ollama.js";
import { loadAgents } from "./agentManager.js";
import { listExecToolsWithStatus } from "./toolManager.js";
import { refreshServers } from "./mcpClient.js";
import { getSetupStatus } from "./setupCheck.js";
import type { McpServerStatus, McpToolInfo } from "../types/mcp.js";
import type { AgentWithStatus } from "../types/agent.js";
import type { ExecToolWithStatus } from "../types/execTool.js";
import type { OllamaModel } from "../types/ollama.js";

vi.mock("./ollama.js", () => ({ listModels: vi.fn() }));
vi.mock("./agentManager.js", () => ({ loadAgents: vi.fn() }));
vi.mock("./toolManager.js", () => ({ listExecToolsWithStatus: vi.fn() }));
vi.mock("./mcpClient.js", () => ({ refreshServers: vi.fn() }));

const mcpTool = (name: string, enabled: boolean, installed?: boolean): McpToolInfo => ({
  id: `tools.${name}`,
  name,
  description: "",
  enabled,
  requiresApproval: true,
  ...(installed !== undefined ? { installed } : {}),
});
const toolServer = (overrides: Partial<McpServerStatus> = {}): McpServerStatus => ({
  id: "tools",
  url: "http://127.0.0.1:8767/mcp",
  knowledgeBase: false,
  state: "online",
  tools: [],
  skippedTools: 0,
  checkedAt: 1,
  ...overrides,
});

const agent = (id: string, model: string, enabled = true) => ({ id, name: id, model, enabled }) as AgentWithStatus;
const tool = (id: string, availability: "available" | "unavailable") =>
  ({ id, name: id, executable: id, enabled: true, availability }) as ExecToolWithStatus;

beforeEach(() => {
  vi.mocked(listModels).mockResolvedValue([{ name: "llama3:latest" }, { name: "nomic-embed-text:latest" }] as OllamaModel[]);
  vi.mocked(loadAgents).mockResolvedValue([agent("recon", "llama3"), agent("validator", "qwen2.5:14b"), agent("off", "gone", false)]);
  vi.mocked(listExecToolsWithStatus).mockReturnValue([
    tool("nmap", "available"),
    tool("definitely-not-installed-8rack", "unavailable"),
    tool("subfinder", "unavailable"),
  ]);
  vi.mocked(refreshServers).mockResolvedValue([]);
});

describe("getSetupStatus", () => {
  it("lists each enabled agent's model once, with the pull command when missing", async () => {
    const status = await getSetupStatus();
    expect(status.ollama.state).toBe("ok");
    const llama = status.models.find((m) => m.label === "llama3");
    expect(llama?.state).toBe("ok");
    const qwen = status.models.find((m) => m.label === "qwen2.5:14b");
    expect(qwen).toMatchObject({ state: "missing", fix: "ollama pull qwen2.5:14b" });
    expect(status.models.some((m) => m.label === "gone")).toBe(false);
    expect(status.ready).toBe(false);
  });

  it("names the install command for a missing recon tool and skips tools it has none for", async () => {
    const { tools } = await getSetupStatus();
    expect(tools.map((t) => t.label)).toEqual(["nmap", "subfinder"]);
    expect(tools[1]).toMatchObject({ state: "missing" });
    expect(tools[1].fix).toContain("subfinder");
  });

  it("counts a tool missing here as ready when agents run it on a tool server", async () => {
    vi.mocked(refreshServers).mockResolvedValue([toolServer({ tools: [mcpTool("subfinder", true, true)] })]);
    const { tools } = await getSetupStatus();
    expect(tools.find((t) => t.label === "subfinder")).toMatchObject({ state: "ok", detail: expect.stringContaining('"tools"') });
  });

  it("doesn't count a tool server's copy that is disabled or not installed there", async () => {
    vi.mocked(refreshServers).mockResolvedValue([toolServer({ id: "a", tools: [mcpTool("subfinder", false, true)] })]);
    expect((await getSetupStatus()).tools.find((t) => t.label === "subfinder")?.state).toBe("missing");
    vi.mocked(refreshServers).mockResolvedValue([toolServer({ id: "b", tools: [mcpTool("subfinder", true, false)] })]);
    expect((await getSetupStatus()).tools.find((t) => t.label === "subfinder")?.state).toBe("missing");
  });

  it("lists each tool server, and every enabled tool it lacks with how to install it", async () => {
    vi.mocked(refreshServers).mockResolvedValue([
      toolServer({ tools: [mcpTool("nmap", true, true), mcpTool("nikto", true, false), mcpTool("gau", true, false), mcpTool("sqlmap", false, false)] }),
      toolServer({ id: "rag", knowledgeBase: true }),
    ]);
    const status = await getSetupStatus();
    expect(status.toolServers).toEqual([
      expect.objectContaining({ id: "mcp:tools", state: "ok", detail: "Online, 1 of 3 enabled tools installed" }),
      expect.objectContaining({ id: "mcp-tool:tools.nikto", state: "missing", fix: "sudo apt install nikto" }),
      expect.objectContaining({ id: "mcp-tool:tools.gau", state: "missing", fix: expect.stringContaining("getallurls") }),
    ]);
    expect(status.ready).toBe(false);
  });

  it("reports a tool server it can't reach", async () => {
    vi.mocked(refreshServers).mockResolvedValue([toolServer({ state: "error", error: "connect ECONNREFUSED" })]);
    const { toolServers } = await getSetupStatus();
    expect(toolServers).toEqual([expect.objectContaining({ id: "mcp:tools", state: "missing", detail: "connect ECONNREFUSED" })]);
  });

  it("reports Ollama missing and skips the model checks when it can't be reached", async () => {
    vi.mocked(listModels).mockRejectedValue(new Error("connect ECONNREFUSED"));
    const status = await getSetupStatus();
    expect(status.ollama).toMatchObject({ state: "missing", fix: "ollama serve" });
    expect(status.models).toEqual([]);
    expect(status.ready).toBe(false);
  });
});
