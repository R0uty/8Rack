import { beforeEach, describe, expect, it, vi } from "vitest";
import { listModels } from "./ollama.js";
import { loadAgents } from "./agentManager.js";
import { refreshServers } from "./mcpClient.js";
import { getSetupStatus } from "./setupCheck.js";
import type { McpServerStatus, McpToolInfo } from "../types/mcp.js";
import type { AgentWithStatus } from "../types/agent.js";
import type { OllamaModel } from "../types/ollama.js";

vi.mock("./ollama.js", () => ({ listModels: vi.fn() }));
vi.mock("./agentManager.js", () => ({ loadAgents: vi.fn() }));
vi.mock("../extensions/scannerRegistry.js", () => ({
  listScanProfiles: () => [
    { id: "quick", name: "Quick Recon", description: "", icon: "", steps: [{ toolId: "dig", arguments: [] }, { toolId: "httpx", arguments: [] }] },
  ],
}));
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
/** Everything the scan profile above and the Director's objectives need, enabled and installed. */
const neededTools = () => ["dig", "httpx", "nmap", "http_request"].map((n) => mcpTool(n, true, true));

beforeEach(() => {
  vi.mocked(listModels).mockResolvedValue([{ name: "llama3:latest" }, { name: "nomic-embed-text:latest" }] as OllamaModel[]);
  vi.mocked(loadAgents).mockResolvedValue([agent("recon", "llama3"), agent("validator", "qwen2.5:14b"), agent("off", "gone", false)]);
  vi.mocked(refreshServers).mockResolvedValue([toolServer({ tools: neededTools() })]);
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

  it("reports a needed tool the tool server doesn't have", async () => {
    vi.mocked(refreshServers).mockResolvedValue([
      toolServer({ tools: [mcpTool("dig", true, true), mcpTool("httpx", false, true), mcpTool("nmap", true, true)] }),
    ]);
    const { toolServers, ready } = await getSetupStatus();
    expect(toolServers).toEqual([
      expect.objectContaining({ id: "mcp:tools", state: "ok" }),
      expect.objectContaining({
        id: "needed:httpx",
        state: "missing",
        detail: expect.stringContaining("enable it in Tools → MCP servers"),
      }),
      expect.objectContaining({ id: "needed:http_request", state: "missing", fix: "sudo apt install curl" }),
    ]);
    expect(toolServers[1].detail).toContain("Quick Recon");
    expect(ready).toBe(false);
  });

  it("doesn't list a needed tool twice when it is enabled but not installed", async () => {
    vi.mocked(refreshServers).mockResolvedValue([
      toolServer({ tools: [...neededTools().filter((t) => t.name !== "nmap"), mcpTool("nmap", true, false)] }),
    ]);
    const ids = (await getSetupStatus()).toolServers.map((i) => i.id);
    expect(ids).toEqual(["mcp:tools", "mcp-tool:tools.nmap"]);
  });

  it("is ready when the tool server has every needed tool", async () => {
    expect((await getSetupStatus()).toolServers).toEqual([expect.objectContaining({ id: "mcp:tools", state: "ok" })]);
  });

  it("says the tool server is offline instead of listing every tool missing", async () => {
    vi.mocked(refreshServers).mockResolvedValue([toolServer({ state: "error", error: "connect ECONNREFUSED" })]);
    const { toolServers } = await getSetupStatus();
    expect(toolServers).toEqual([expect.objectContaining({ id: "mcp:tools", state: "missing", detail: "connect ECONNREFUSED" })]);
  });

  it("says when no tool server is configured", async () => {
    vi.mocked(refreshServers).mockResolvedValue([toolServer({ id: "rag", knowledgeBase: true })]);
    const { toolServers, ready } = await getSetupStatus();
    expect(toolServers).toEqual([
      expect.objectContaining({ id: "mcp:none", state: "missing", detail: expect.stringContaining("MCP_SERVERS") }),
    ]);
    expect(ready).toBe(false);
  });

  it("lists each tool server, and every enabled tool it lacks with how to install it", async () => {
    vi.mocked(refreshServers).mockResolvedValue([
      toolServer({ tools: [...neededTools(), mcpTool("nikto", true, false), mcpTool("gau", true, false), mcpTool("sqlmap", false, false)] }),
      toolServer({ id: "rag", knowledgeBase: true }),
    ]);
    const status = await getSetupStatus();
    expect(status.toolServers).toEqual([
      expect.objectContaining({ id: "mcp:tools", state: "ok", detail: "Online, 4 of 6 enabled tools installed" }),
      expect.objectContaining({ id: "mcp-tool:tools.nikto", state: "missing", fix: "sudo apt install nikto" }),
      expect.objectContaining({ id: "mcp-tool:tools.gau", state: "missing", fix: expect.stringContaining("getallurls") }),
    ]);
    expect(status.ready).toBe(false);
  });

  it("reports Ollama missing and skips the model checks when it can't be reached", async () => {
    vi.mocked(listModels).mockRejectedValue(new Error("connect ECONNREFUSED"));
    const status = await getSetupStatus();
    expect(status.ollama).toMatchObject({ state: "missing", fix: "ollama serve" });
    expect(status.models).toEqual([]);
    expect(status.ready).toBe(false);
  });
});
