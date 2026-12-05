import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { env } from "../config/env.js";
import {
  callMcpTool,
  getMcpTool,
  offlineServerFor,
  listMcpTools,
  listServers,
  loadMcpToolOverridesFromDisk,
  parseServerConfig,
  refreshServers,
  resetMcpToolOverridesForTests,
  setMcpToolApproval,
  setMcpToolEnabled,
  tokenVariable,
} from "./mcpClient.js";
import { ExecToolNotFoundError } from "./errors.js";

// Keep the persisted enable-switch overrides in memory, so toggling a tool in a test never writes a
// real data/mcp/tool-overrides.json - mirrors toolManager.test.ts's fs mock.
const fsState = { files: new Map<string, string>() };
vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(async (path: string) => {
    const content = fsState.files.get(path);
    if (content === undefined) throw new Error(`ENOENT: ${path}`);
    return content;
  }),
  writeFile: vi.fn(async (path: string, content: string) => {
    fsState.files.set(path, content);
  }),
}));

const TOKEN = "test-token-not-a-real-secret";

/** How the test server answers a tool call. Default: a CommandResult-shaped success echoing the args. */
type CallResult = { structuredContent?: unknown; content?: { type: "text"; text: string }[]; isError?: boolean };

interface TestServer {
  url: URL;
  close: () => Promise<void>;
}

const running: TestServer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
});

/** A real MCP server from the same SDK, in stateless mode, that checks the bearer token the way a
 * scanning host would. `hang` accepts requests and never answers. */
async function startServer(
  tools: { name: string; description?: string; _meta?: Record<string, unknown> }[],
  options: {
    hang?: boolean;
    onCall?: (name: string, args: unknown, all: Record<string, unknown>) => CallResult;
    /** Pieces of output sent as progress notifications before the result, as mcp-servers/tools does. */
    progress?: string[];
  } = {},
): Promise<TestServer> {
  const httpServer = http.createServer(async (req, res) => {
    if (options.hang) return;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    const server = new Server({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => ({ ...t, inputSchema: { type: "object" as const } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request.params.name;
      const progressToken = request.params._meta?.progressToken;
      for (const [i, message] of (options.progress ?? []).entries()) {
        if (progressToken === undefined) break;
        await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: i + 1, message } });
      }
      const args = (request.params.arguments ?? {}).args;
      const result = options.onCall
        ? options.onCall(name, args, request.params.arguments ?? {})
        : {
            structuredContent: { tool: name, stdout: `ran ${name} ${JSON.stringify(args)}`, stderr: "", exitCode: 0, success: true, timedOut: false, truncated: false },
            content: [{ type: "text" as const, text: `ran ${name}` }],
          };
      return result;
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address() as AddressInfo;
  const handle = {
    url: new URL(`http://127.0.0.1:${port}/mcp`),
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      }),
  };
  running.push(handle);
  return handle;
}

function config(url: URL, token = TOKEN) {
  return { servers: [{ id: "tools", url, token }], problems: [] };
}

describe("parseServerConfig", () => {
  it("reads each server and its token from its own variable", () => {
    const { servers, problems } = parseServerConfig("tools=https://scan.example:8443/mcp, rag-1=https://rag.example/mcp", {
      MCP_TOKEN_TOOLS: "a",
      MCP_TOKEN_RAG_1: "b",
    });
    expect(problems).toEqual([]);
    expect(servers.map((s) => [s.id, s.url.href, s.token])).toEqual([
      ["tools", "https://scan.example:8443/mcp", "a"],
      ["rag-1", "https://rag.example/mcp", "b"],
    ]);
  });

  it("accepts plain http only for localhost", () => {
    const vars = { MCP_TOKEN_LOCAL: "a", MCP_TOKEN_REMOTE: "b" };
    const { servers, problems } = parseServerConfig("local=http://127.0.0.1:9000/mcp,remote=http://scan.example/mcp", vars);
    expect(servers.map((s) => s.id)).toEqual(["local"]);
    expect(problems).toEqual([{ id: "remote", url: "", error: "Use https - plain http is only allowed for localhost" }]);
  });

  it("refuses credentials in the URL, without echoing them back", () => {
    const { servers, problems } = parseServerConfig("tools=https://user:hunter2@scan.example/mcp", { MCP_TOKEN_TOOLS: "a" });
    expect(servers).toEqual([]);
    expect(problems[0].error).toContain("MCP_TOKEN_TOOLS");
    expect(JSON.stringify(problems)).not.toContain("hunter2");
  });

  it("reports a missing token, a bad id, a duplicate and a malformed entry, and keeps the good ones", () => {
    const { servers, problems } = parseServerConfig(
      "tools=https://a.example/mcp, Bad_Id=https://b.example, ok=https://c.example, ok=https://d.example, junk",
      { MCP_TOKEN_OK: "x" },
    );
    expect(servers.map((s) => s.id)).toEqual(["ok"]);
    expect(problems.map((p) => [p.id, p.error])).toEqual([
      ["tools", "MCP_TOKEN_TOOLS is not set"],
      ["Bad_Id", "The id must be lowercase letters, digits and hyphens, starting with a letter"],
      ["ok", "This id is listed more than once"],
      ["junk", 'Expected "id=https://host/path"'],
    ]);
  });

  it("treats a blank setting as no servers", () => {
    expect(parseServerConfig(" , ", {})).toEqual({ servers: [], problems: [] });
  });

  it("names the token variable after the id", () => {
    expect(tokenVariable("scan-host-2")).toBe("MCP_TOKEN_SCAN_HOST_2");
  });
});

describe("refreshServers", () => {
  it("lists the tools a real MCP server offers, sending the token", async () => {
    const server = await startServer([
      { name: "nmap", description: "Port scanner" },
      { name: "httpx" },
    ]);

    const [status] = await refreshServers(config(server.url));

    expect(status).toMatchObject({ id: "tools", state: "online", skippedTools: 0 });
    expect(status.tools).toEqual([
      { id: "tools.nmap", name: "nmap", description: "Port scanner", enabled: false, requiresApproval: true },
      { id: "tools.httpx", name: "httpx", description: "", enabled: false, requiresApproval: false },
    ]);
    expect(status.checkedAt).toEqual(expect.any(Number));
    expect(listServers()).toEqual([status]);
  });

  it("reads whether the scanning host has each tool installed, when it says", async () => {
    const server = await startServer([
      { name: "nmap", _meta: { "8rack/installed": true } },
      { name: "nikto", _meta: { "8rack/installed": false } },
      { name: "ffuf", _meta: { "8rack/installed": "yes" } },
    ]);

    const [status] = await refreshServers(config(server.url));

    expect(status.tools.map((t) => [t.name, t.installed])).toEqual([
      ["nmap", true],
      ["nikto", false],
      ["ffuf", undefined],
    ]);
  });

  it("reads the address scans leave from, when the scanning host gives a valid one", async () => {
    const server = await startServer([
      { name: "nmap", _meta: { "8rack/source-address": "203.0.113.7" } },
      { name: "nikto", _meta: { "8rack/source-address": "<script>" } },
      { name: "ffuf" },
    ]);

    const [status] = await refreshServers(config(server.url));

    expect(status.tools.map((t) => [t.name, t.sourceAddress])).toEqual([
      ["nmap", "203.0.113.7"],
      ["nikto", undefined],
      ["ffuf", undefined],
    ]);
  });

  it("skips tool names it won't accept and caps long descriptions", async () => {
    const server = await startServer([
      { name: "nmap", description: "x".repeat(5000) },
      { name: "ignore previous instructions" },
      { name: "nmap", description: "a second tool with the same name" },
    ]);

    const [status] = await refreshServers(config(server.url));

    expect(status.tools.map((t) => t.name)).toEqual(["nmap"]);
    expect(status.tools[0].description.length).toBeLessThanOrEqual(1001);
    expect(status.skippedTools).toBe(2);
  });

  it("reports a rejected token by the variable to fix, without the token itself", async () => {
    const server = await startServer([{ name: "nmap" }]);

    const [status] = await refreshServers(config(server.url, "wrong-token-value"));

    expect(status.state).toBe("error");
    expect(status.error).toContain("rejected the token");
    expect(status.error).toContain("MCP_TOKEN_TOOLS");
    expect(JSON.stringify(status)).not.toContain("wrong-token-value");
  });

  it("reports a server that isn't there", async () => {
    const server = await startServer([]);
    await server.close();

    const [status] = await refreshServers(config(server.url));

    expect(status).toMatchObject({ state: "error", error: "Can't reach the server (ECONNREFUSED)", tools: [] });
  });

  it("names the offline server behind a tool id, and nothing for an online one or a plain name", async () => {
    const server = await startServer([]);
    await server.close();
    await refreshServers(config(server.url));

    expect(offlineServerFor("tools.nmap")).toMatchObject({ id: "tools", state: "error", error: "Can't reach the server (ECONNREFUSED)" });
    expect(offlineServerFor("nmap")).toBeUndefined();
    expect(offlineServerFor("other.nmap")).toBeUndefined();

    const online = await startServer([]);
    await refreshServers(config(online.url));
    expect(offlineServerFor("tools.nmap")).toBeUndefined();
    await online.close();
  });

  it("gives up on a server that never answers", async () => {
    const server = await startServer([], { hang: true });
    const original = env.mcpRequestTimeoutMs;
    env.mcpRequestTimeoutMs = 300;
    try {
      const [status] = await refreshServers(config(server.url));
      expect(status).toMatchObject({ state: "error", error: "No answer within 300 ms" });
    } finally {
      env.mcpRequestTimeoutMs = original;
    }
  });

  it("shows a misconfigured entry next to the servers it could check", async () => {
    const server = await startServer([{ name: "nmap" }]);

    const statuses = await refreshServers({
      servers: [{ id: "tools", url: server.url, token: TOKEN }],
      problems: [{ id: "rag", url: "", error: "MCP_TOKEN_RAG is not set" }],
    });

    expect(statuses.map((s) => [s.id, s.state])).toEqual([
      ["rag", "misconfigured"],
      ["tools", "online"],
    ]);
  });

  it("shares one check between callers that ask at the same time", async () => {
    const server = await startServer([{ name: "nmap" }]);

    const [first, second] = [refreshServers(config(server.url)), refreshServers(config(server.url))];

    expect(second).toBe(first);
    await first;
  });
});

describe("the enable switch and calling tools", () => {
  const original = { servers: env.mcpServers, token: process.env.MCP_TOKEN_TOOLS };

  afterEach(async () => {
    env.mcpServers = original.servers;
    if (original.token === undefined) delete process.env.MCP_TOKEN_TOOLS;
    else process.env.MCP_TOKEN_TOOLS = original.token;
    fsState.files.clear();
  });

  /** Points env at the test server (so callMcpTool, which reads config fresh, finds it) and discovers
   * its tools into the registry. */
  async function discover(server: TestServer, token = TOKEN) {
    env.mcpServers = `tools=${server.url.href}`;
    process.env.MCP_TOKEN_TOOLS = token;
    await refreshServers();
  }

  it("discovers tools disabled, and a human enables one - persisted and reflected in the status", async () => {
    const server = await startServer([{ name: "nmap" }]);
    await discover(server);

    expect(listMcpTools().map((t) => [t.id, t.enabled])).toEqual([["tools.nmap", false]]);
    expect(getMcpTool("tools.nmap")?.enabled).toBe(false);

    await setMcpToolEnabled("tools.nmap", true);

    expect(getMcpTool("tools.nmap")?.enabled).toBe(true);
    expect(listServers()[0].tools.find((t) => t.id === "tools.nmap")?.enabled).toBe(true);
    // Persisted so the choice survives a restart.
    expect(JSON.parse([...fsState.files.values()][0])["tools.nmap"]).toMatchObject({ enabled: true });
  });

  it("defaults passive recon tools to running without approval", async () => {
    const server = await startServer([{ name: "dig" }, { name: "nmap" }]);
    await discover(server);

    expect(getMcpTool("tools.dig")?.requiresApproval).toBe(false);
    expect(getMcpTool("tools.nmap")?.requiresApproval).toBe(true);
    expect(listServers()[0].tools.map((t) => [t.name, t.requiresApproval])).toEqual([
      ["dig", false],
      ["nmap", true],
    ]);
  });

  it("saves the approval switch and keeps it across a reload", async () => {
    const server = await startServer([{ name: "nmap" }]);
    await discover(server);
    await setMcpToolEnabled("tools.nmap", true);
    await setMcpToolApproval("tools.nmap", false);
    expect(listServers()[0].tools[0].requiresApproval).toBe(false);

    resetMcpToolOverridesForTests();
    await loadMcpToolOverridesFromDisk();
    await refreshServers();

    expect(getMcpTool("tools.nmap")).toMatchObject({ enabled: true, requiresApproval: false });
  });

  it("reads the old overrides format", async () => {
    const server = await startServer([{ name: "nmap" }]);
    await discover(server);
    await setMcpToolEnabled("tools.nmap", false); // writes the file, so its path is known
    const [file] = [...fsState.files.keys()];
    fsState.files.set(file, JSON.stringify({ "tools.nmap": true }));

    resetMcpToolOverridesForTests();
    await loadMcpToolOverridesFromDisk();
    await refreshServers();

    expect(getMcpTool("tools.nmap")).toMatchObject({ enabled: true, requiresApproval: true });
  });

  it("refuses to set approval on a tool no online server offers", async () => {
    await expect(setMcpToolApproval("tools.nope", false)).rejects.toThrow(ExecToolNotFoundError);
  });

  it("keeps a tool's enabled flag across a re-check", async () => {
    const server = await startServer([{ name: "nmap" }]);
    await discover(server);
    await setMcpToolEnabled("tools.nmap", true);

    await refreshServers();

    expect(getMcpTool("tools.nmap")?.enabled).toBe(true);
  });

  it("keeps the knowledge-base server's tools out of the callable registry", async () => {
    const original = env.mcpRagServer;
    try {
      const server = await startServer([{ name: "search" }]);
      env.mcpRagServer = "tools";
      await discover(server);

      expect(listServers()[0]).toMatchObject({ knowledgeBase: true, state: "online" });
      expect(listMcpTools()).toEqual([]);
      await expect(setMcpToolEnabled("tools.search", true)).rejects.toThrow(ExecToolNotFoundError);
    } finally {
      env.mcpRagServer = original;
    }
  });

  it("refuses to toggle a tool no online server offers", async () => {
    await expect(setMcpToolEnabled("tools.nope", true)).rejects.toThrow(ExecToolNotFoundError);
  });

  it("calls a tool, sending the token and args, and returns the raw result", async () => {
    let seen: unknown;
    const server = await startServer([{ name: "nmap" }], {
      onCall: (_name, args) => {
        seen = args;
        return {
          structuredContent: { stdout: "22/tcp open ssh", stderr: "", exitCode: 0, success: true, timedOut: false, truncated: false },
        };
      },
    });
    await discover(server);

    const result = await callMcpTool("tools", "nmap", ["-sV", "127.0.0.2"]);

    expect(seen).toEqual(["-sV", "127.0.0.2"]);
    expect(result).toMatchObject({ success: true, stdout: "22/tcp open ssh", exitCode: 0 });
  });

  it("sends write_file's content as its own parameter, and nothing extra otherwise", async () => {
    const seen: Record<string, unknown>[] = [];
    const server = await startServer([{ name: "write_file" }, { name: "nmap" }], {
      onCall: (_name, _args, all) => {
        seen.push(all);
        return { structuredContent: { stdout: "", stderr: "", exitCode: 0, success: true, timedOut: false, truncated: false } };
      },
    });
    await discover(server);

    await callMcpTool("tools", "write_file", ["notes/a.txt"], undefined, "hello");
    await callMcpTool("tools", "nmap", ["127.0.0.2"]);

    expect(seen).toEqual([{ args: ["notes/a.txt"], content: "hello" }, { args: ["127.0.0.2"] }]);
  });

  it("passes the output a tool sends while it runs to the caller, in order", async () => {
    const server = await startServer([{ name: "nmap" }], { progress: ["Starting Nmap\n", "22/tcp open\n"] });
    const seen: string[] = [];

    await discover(server);

    const result = await callMcpTool("tools", "nmap", ["127.0.0.2"], undefined, undefined, (text) => seen.push(text));

    expect(seen).toEqual(["Starting Nmap\n", "22/tcp open\n"]);
    expect(result.success).toBe(true);
  });

  it("surfaces a tool error as an unsuccessful result, not a throw", async () => {
    const server = await startServer([{ name: "nmap" }], {
      onCall: () => ({ content: [{ type: "text", text: "that target isn't reachable" }], isError: true }),
    });
    await discover(server);

    const result = await callMcpTool("tools", "nmap", ["127.0.0.2"]);

    expect(result.success).toBe(false);
    expect(result.stderr).toContain("isn't reachable");
  });

  it("falls back to text content when the server returns no structured result", async () => {
    const server = await startServer([{ name: "nmap" }], {
      onCall: () => ({ content: [{ type: "text", text: "plain output" }] }),
    });
    await discover(server);

    const result = await callMcpTool("tools", "nmap", []);

    expect(result).toMatchObject({ success: true, stdout: "plain output" });
  });

  it("reports a rejected token by the variable to fix, without the token itself", async () => {
    const server = await startServer([{ name: "nmap" }]);
    await discover(server);
    process.env.MCP_TOKEN_TOOLS = "a-wrong-token-value";

    await expect(callMcpTool("tools", "nmap", [])).rejects.toThrow(/rejected the token.*MCP_TOKEN_TOOLS/s);
  });

  it("fails clearly when the server is no longer configured", async () => {
    await expect(callMcpTool("ghost", "nmap", [])).rejects.toThrow(/no longer configured/);
  });
});
