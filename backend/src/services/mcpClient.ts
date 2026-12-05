import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { env } from "../config/env.js";
import { ExecToolNotFoundError, McpRequestError } from "./errors.js";
import type { McpServerStatus, McpToolInfo } from "../types/mcp.js";
import { toolNamesWhere } from "./toolProfiles.js";

/**
 * 8Rack as an MCP client (see "Knowledge base and MCP" in DEVELOPMENT.md):
 * connect to the servers named in `.env`, list the tools they offer, and call a tool on one.
 *
 * `callTool` has exactly one caller so far - knowledgeBase.ts, for the RAG server. Agents never reach it
 * directly: calling MCP tools from an agent needs the approval gate and enable switch (TODO.md, MCP step 3).
 *
 * Every check and call opens a connection and closes it again, rather than holding connections open:
 * calls are rare and short, and a server that restarts needs no reconnect logic.
 */

export interface McpServerConfig {
  id: string;
  url: URL;
  token: string;
}

interface ConfigProblem {
  id: string;
  url: string;
  error: string;
}

const SERVER_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Tool names and descriptions come from the server and end up in front of the model, so only plain
 * names are accepted - the characters MCP itself recommends - and descriptions are capped. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_TOOLS_PER_SERVER = 200;
const MAX_TOOL_PAGES = 20;
const MAX_DESCRIPTION_CHARS = 1000;
const MAX_ERROR_CHARS = 300;

export function tokenVariable(id: string): string {
  return `MCP_TOKEN_${id.toUpperCase().replace(/-/g, "_")}`;
}

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127\./.test(url.hostname);
}

/**
 * Reads `MCP_SERVERS` - comma-separated `id=url` entries - and each server's token from
 * `MCP_TOKEN_<ID>`. A bad entry is reported as a problem rather than thrown, so one typo doesn't take
 * the other servers (or the backend) down with it.
 */
export function parseServerConfig(
  raw: string,
  vars: Record<string, string | undefined>,
): { servers: McpServerConfig[]; problems: ConfigProblem[] } {
  const servers: McpServerConfig[] = [];
  const problems: ConfigProblem[] = [];
  const seen = new Set<string>();

  for (const entry of raw.split(",").map((e) => e.trim()).filter(Boolean)) {
    const separator = entry.indexOf("=");
    if (separator < 1) {
      problems.push({ id: entry.slice(0, 32), url: "", error: 'Expected "id=https://host/path"' });
      continue;
    }
    const id = entry.slice(0, separator).trim();
    const rawUrl = entry.slice(separator + 1).trim();
    const problem = (error: string) => problems.push({ id, url: "", error });

    if (!SERVER_ID.test(id)) {
      problem("The id must be lowercase letters, digits and hyphens, starting with a letter");
      continue;
    }
    if (seen.has(id)) {
      problem("This id is listed more than once");
      continue;
    }
    seen.add(id);

    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      problem("The URL isn't valid");
      continue;
    }
    // Shown in the UI - and a token belongs in its own variable, not in a URL that ends up in logs.
    if (url.username || url.password) {
      problem(`Remove the credentials from the URL and put the token in ${tokenVariable(id)}`);
      continue;
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) {
      problem("Use https - plain http is only allowed for localhost");
      continue;
    }
    const token = vars[tokenVariable(id)]?.trim();
    if (!token) {
      problems.push({ id, url: url.href, error: `${tokenVariable(id)} is not set` });
      continue;
    }
    servers.push({ id, url, token });
  }
  return { servers, problems };
}

function configuredServers() {
  return parseServerConfig(env.mcpServers, process.env);
}

function misconfigured(problem: ConfigProblem): McpServerStatus {
  return { ...problem, knowledgeBase: problem.id === env.mcpRagServer, state: "misconfigured", tools: [], skippedTools: 0, checkedAt: null };
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function describeError(err: unknown, server: McpServerConfig, timeoutMs: number): string {
  if (err instanceof StreamableHTTPError && (err.code === 401 || err.code === 403)) {
    return `The server rejected the token (HTTP ${err.code}). Check ${tokenVariable(server.id)}.`;
  }
  if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
    return `No answer within ${timeoutMs} ms`;
  }
  const code = (err as { cause?: { code?: unknown } })?.cause?.code;
  if (typeof code === "string") return `Can't reach the server (${code})`;
  return truncate(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS);
}

/** The catalog id 8Rack gives a server's tool - `<serverId>.<name>`. serverId already matches
 * SERVER_ID and name matches TOOL_NAME, so the result stays within the accepted characters and two
 * servers offering the same tool name never collide. */
export function qualifiedToolId(serverId: string, toolName: string): string {
  return `${serverId}.${toolName}`;
}

/** Keeps only tools with an accepted name, once each, up to the cap. `enabled` is filled in later
 * from the persisted overrides (see rebuildToolRegistry) - false here is just a placeholder. */
/** The `_meta` key mcp-servers/tools sets on each listed tool: is its executable installed there. */
export const INSTALLED_META_KEY = "8rack/installed";

/** The `_meta` key mcp-servers/tools sets on each listed tool when TOOLS_SOURCE_ADDRESS is set. */
export const SOURCE_ADDRESS_META_KEY = "8rack/source-address";

type OfferedTool = { name: string; description?: string; _meta?: Record<string, unknown> };

function acceptedTools(serverId: string, offered: OfferedTool[]): McpToolInfo[] {
  const tools: McpToolInfo[] = [];
  const names = new Set<string>();
  for (const tool of offered) {
    if (tools.length >= MAX_TOOLS_PER_SERVER) break;
    if (!TOOL_NAME.test(tool.name) || names.has(tool.name)) continue;
    names.add(tool.name);
    const installed = tool._meta?.[INSTALLED_META_KEY];
    // Shown on approval cards, so only an IP address is taken from the server.
    const sourceAddress = tool._meta?.[SOURCE_ADDRESS_META_KEY];
    tools.push({
      id: qualifiedToolId(serverId, tool.name),
      name: tool.name,
      description: truncate((tool.description ?? "").trim(), MAX_DESCRIPTION_CHARS),
      enabled: false,
      requiresApproval: true,
      ...(typeof installed === "boolean" ? { installed } : {}),
      ...(typeof sourceAddress === "string" && isIP(sourceAddress) ? { sourceAddress } : {}),
    });
  }
  return tools;
}

function openClient(server: McpServerConfig) {
  const client = new Client({ name: "8rack", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(server.url, {
    requestInit: { headers: { Authorization: `Bearer ${server.token}` } },
    // The SDK's default, set here on purpose: a redirect to another origin must not carry the token.
    redirectPolicy: "same-origin",
  });
  return { client, transport };
}

async function checkServer(server: McpServerConfig): Promise<McpServerStatus> {
  const base = { id: server.id, url: server.url.href, knowledgeBase: server.id === env.mcpRagServer };
  const timeout = env.mcpRequestTimeoutMs;
  const { client, transport } = openClient(server);

  try {
    await client.connect(transport, { timeout });
    const offered: OfferedTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { timeout });
      offered.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor || offered.length > MAX_TOOLS_PER_SERVER) break;
    }
    const tools = acceptedTools(server.id, offered);
    return { ...base, state: "online", tools, skippedTools: offered.length - tools.length, checkedAt: Date.now() };
  } catch (err) {
    return { ...base, state: "error", error: describeError(err, server, timeout), tools: [], skippedTools: 0, checkedAt: Date.now() };
  } finally {
    await client.close().catch(() => {});
  }
}

function errorText(content: unknown): string {
  const text = Array.isArray(content)
    ? content
        .filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join(" ")
    : "";
  return truncate(text.trim() || "The tool reported an error", MAX_ERROR_CHARS);
}

/**
 * Calls one tool on a configured server and returns its structured result. Every failure - not
 * configured, unreachable, timed out, rejected the token, or an error the tool itself reported - is an
 * McpRequestError naming the server.
 */
export async function callTool(
  serverId: string,
  name: string,
  args: Record<string, unknown>,
  timeout = env.mcpRequestTimeoutMs,
): Promise<Record<string, unknown>> {
  const { servers, problems } = configuredServers();
  const server = servers.find((s) => s.id === serverId);
  if (!server) {
    const problem = problems.find((p) => p.id === serverId);
    throw new McpRequestError(
      problem ? `MCP server "${serverId}" is misconfigured: ${problem.error}` : `MCP server "${serverId}" isn't in MCP_SERVERS`,
    );
  }

  const { client, transport } = openClient(server);
  try {
    await client.connect(transport, { timeout });
    const result = (await client.callTool({ name, arguments: args }, undefined, { timeout })) as {
      isError?: boolean;
      content?: unknown;
      structuredContent?: unknown;
    };
    if (result.isError) throw new McpRequestError(`MCP server "${serverId}": ${errorText(result.content)}`);
    const structured = result.structuredContent;
    if (!structured || typeof structured !== "object" || Array.isArray(structured)) {
      throw new McpRequestError(`MCP server "${serverId}" returned no structured result from ${name}`);
    }
    return structured as Record<string, unknown>;
  } catch (err) {
    if (err instanceof McpRequestError) throw err;
    throw new McpRequestError(`MCP server "${serverId}": ${describeError(err, server, timeout)}`);
  } finally {
    await client.close().catch(() => {});
  }
}

function sortById(statuses: McpServerStatus[]): McpServerStatus[] {
  return statuses.sort((a, b) => a.id.localeCompare(b.id));
}

let lastStatuses: McpServerStatus[] | null = null;
let inFlight: Promise<McpServerStatus[]> | null = null;

/** The result of the last check, or - before the first one finishes - each configured server as
 * `checking`. */
export function listServers(): McpServerStatus[] {
  if (lastStatuses) return lastStatuses;
  const { servers, problems } = configuredServers();
  return sortById([
    ...servers.map(
      (s): McpServerStatus => ({
        id: s.id,
        url: s.url.href,
        knowledgeBase: s.id === env.mcpRagServer,
        state: "checking",
        tools: [],
        skippedTools: 0,
        checkedAt: null,
      }),
    ),
    ...problems.map(misconfigured),
  ]);
}

/** The status of the configured server a `<server>.<tool>` id names, when that server isn't online
 * (unreachable, rejected the token, or not checked yet). Undefined for an online server, a server that
 * isn't configured, or an id without a server prefix. */
export function offlineServerFor(toolId: string): McpServerStatus | undefined {
  const dot = toolId.indexOf(".");
  if (dot <= 0) return undefined;
  const status = listServers().find((s) => s.id === toolId.slice(0, dot));
  return status && status.state !== "online" ? status : undefined;
}

/** Checks every configured server at once. Never rejects - a failure is that server's `error` state.
 * Concurrent calls share one check rather than opening a second round of connections. */
export function refreshServers(config = configuredServers()): Promise<McpServerStatus[]> {
  inFlight ??= (async () => {
    try {
      const checked = await Promise.all(config.servers.map(checkServer));
      lastStatuses = sortById([...checked, ...config.problems.map(misconfigured)]);
      // Rebuild the callable-tool registry from this round and stamp each tool's enabled flag onto
      // the statuses the UI reads, so a refresh and the registry never disagree.
      rebuildToolRegistry(lastStatuses);
      return lastStatuses;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/* ---------------------------------------------------------------------------------------------- *
 * Calling tools (MCP step 3) - agents reach a server's tools by name. A discovered tool starts DISABLED; a human enables it (the
 * enabled state is persisted). 8Rack keeps the approval gate, scope check, history and findings
 * ingestion (see toolManager.ts#runMcpRecord) - this module only discovers tools and makes the call.
 * ---------------------------------------------------------------------------------------------- */

/** A callable MCP tool, as the Orchestrator and toolManager see it. */
export interface McpTool {
  /** The catalog id - `<serverId>.<toolName>`, what an agent requests it by. */
  id: string;
  serverId: string;
  toolName: string;
  description: string;
  enabled: boolean;
  /** Whether a human approves each run first (see McpToolInfo.requiresApproval). */
  requiresApproval: boolean;
  /** False when the scanning host says the executable isn't installed (see McpToolInfo.installed). */
  installed?: boolean;
  /** Where this server's scans leave from (see McpToolInfo.sourceAddress). */
  sourceAddress?: string;
}

/** The normalized result of an MCP tool call, shaped so toolManager can build an ExecutionResult. */
export interface McpCallResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** The enable and approval switches per qualified tool id - global (not mission-scoped), one small
 * file: `{"<id>": {"enabled": true, "requiresApproval": false}}`. An older file holds a plain boolean
 * per id (the enable switch alone); it still loads. */
const TOOL_OVERRIDES_FILE = path.resolve(__dirname, "../../data/mcp/tool-overrides.json");

/** Tools that run without a human's approval unless a human says otherwise, by their name on the
 * server: passive lookups and read-only workspace tools (`approvalByDefault` in toolProfiles.ts).
 * Every other tool, an unprofiled one included, asks first by default. */
export const NO_APPROVAL_BY_DEFAULT: ReadonlySet<string> = toolNamesWhere((p) => !p.approvalByDefault);

interface ToolOverride {
  enabled?: boolean;
  requiresApproval?: boolean;
}

/** The persisted switches, keyed by qualified id. Survive refreshes and restarts, and outlive a server
 * being briefly offline (its tools leave the registry below, but their saved switches stay). */
const toolOverrides = new Map<string, ToolOverride>();

function requiresApprovalFor(id: string, toolName: string): boolean {
  return toolOverrides.get(id)?.requiresApproval ?? !NO_APPROVAL_BY_DEFAULT.has(toolName);
}
/** The tools callable right now: only those from currently-online servers, rebuilt on every refresh. */
const mcpTools = new Map<string, McpTool>();

/** Rebuilds `mcpTools` from the latest statuses and stamps each status tool's `enabled` and
 * `requiresApproval` from the persisted overrides (default disabled; approval as NO_APPROVAL_BY_DEFAULT
 * says). Only online servers contribute callable tools. */
function rebuildToolRegistry(statuses: McpServerStatus[]): void {
  mcpTools.clear();
  for (const status of statuses) {
    // The knowledge-base server's tools are called by knowledgeBase.ts with their own arguments, not
    // as argv-style agent tools, so they never join the callable registry (and never get a switch).
    if (status.state !== "online" || status.knowledgeBase) continue;
    for (const tool of status.tools) {
      const enabled = toolOverrides.get(tool.id)?.enabled ?? false;
      const requiresApproval = requiresApprovalFor(tool.id, tool.name);
      // The UI reads these straight off the status.
      tool.enabled = enabled;
      tool.requiresApproval = requiresApproval;
      mcpTools.set(tool.id, {
        id: tool.id,
        serverId: status.id,
        toolName: tool.name,
        description: tool.description,
        enabled,
        requiresApproval,
        ...(tool.installed !== undefined ? { installed: tool.installed } : {}),
        ...(tool.sourceAddress !== undefined ? { sourceAddress: tool.sourceAddress } : {}),
      });
    }
  }
}

async function persistToolOverrides(): Promise<void> {
  const overrides: Record<string, ToolOverride> = {};
  for (const [id, override] of toolOverrides) overrides[id] = override;
  await mkdir(path.dirname(TOOL_OVERRIDES_FILE), { recursive: true });
  await writeFile(TOOL_OVERRIDES_FILE, `${JSON.stringify(overrides, null, 2)}\n`, "utf-8");
}

/** Loads the saved switches. Call once at startup, before the first refresh, so the first
 * registry rebuild already reflects them. Missing file or malformed JSON are treated as "no overrides". */
export async function loadMcpToolOverridesFromDisk(): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(TOOL_OVERRIDES_FILE, "utf-8");
  } catch {
    return;
  }
  let overrides: unknown;
  try {
    overrides = JSON.parse(raw);
  } catch {
    console.warn(`[mcp] ignoring malformed tool overrides file at ${TOOL_OVERRIDES_FILE}`);
    return;
  }
  if (!overrides || typeof overrides !== "object") return;
  for (const [id, value] of Object.entries(overrides as Record<string, unknown>)) {
    if (typeof value === "boolean") {
      toolOverrides.set(id, { enabled: value });
    } else if (value && typeof value === "object") {
      const { enabled, requiresApproval } = value as Record<string, unknown>;
      toolOverrides.set(id, {
        ...(typeof enabled === "boolean" ? { enabled } : {}),
        ...(typeof requiresApproval === "boolean" ? { requiresApproval } : {}),
      });
    }
  }
}

/** For tests: forget the loaded switches, as a restart would. */
export function resetMcpToolOverridesForTests(): void {
  toolOverrides.clear();
}

/** Every currently-callable MCP tool (from online servers), sorted by id. */
export function listMcpTools(): McpTool[] {
  return [...mcpTools.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** The callable tool with this qualified id, or undefined if no online server offers it. */
export function getMcpTool(id: string): McpTool | undefined {
  return mcpTools.get(id);
}

/** Enables or disables a discovered tool. Persisted, and reflected in the registry and the last
 * statuses so the UI updates without a full re-check. */
export async function setMcpToolEnabled(id: string, enabled: boolean): Promise<McpTool> {
  const tool = mcpTools.get(id);
  if (!tool) throw new ExecToolNotFoundError(id);
  toolOverrides.set(id, { ...toolOverrides.get(id), enabled });
  tool.enabled = enabled;
  const statusTool = lastStatuses?.flatMap((s) => s.tools).find((t) => t.id === id);
  if (statusTool) statusTool.enabled = enabled;
  await persistToolOverrides();
  return tool;
}

/** Sets whether a human approves each run of a tool first. Persisted and reflected like the enable
 * switch. With it off, the Orchestrator confirms the run itself (orchestrator.ts); scope is still
 * checked at request and at confirm time. */
export async function setMcpToolApproval(id: string, requiresApproval: boolean): Promise<McpTool> {
  const tool = mcpTools.get(id);
  if (!tool) throw new ExecToolNotFoundError(id);
  toolOverrides.set(id, { ...toolOverrides.get(id), requiresApproval });
  tool.requiresApproval = requiresApproval;
  const statusTool = lastStatuses?.flatMap((s) => s.tools).find((t) => t.id === id);
  if (statusTool) statusTool.requiresApproval = requiresApproval;
  await persistToolOverrides();
  return tool;
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

/** Reads our CommandResult-shaped structuredContent if present, else falls back to text content. A
 * server's output is untrusted, so every field is defaulted rather than assumed. */
function normalizeCallResult(raw: Record<string, unknown>): McpCallResult {
  // The SDK's result type also admits the legacy `{toolResult}` shape - read fields defensively.
  const result = raw as { isError?: unknown; content?: unknown; structuredContent?: unknown };
  if (result.isError) {
    return { success: false, stdout: "", stderr: textOf(result.content) || "The MCP tool reported an error.", exitCode: null, timedOut: false, truncated: false };
  }
  const sc = result.structuredContent;
  if (sc && typeof sc === "object") {
    const r = sc as Record<string, unknown>;
    const has = (k: string) => k in r;
    if (has("stdout") || has("exitCode") || has("success")) {
      return {
        success: r.success === true,
        stdout: typeof r.stdout === "string" ? r.stdout : "",
        stderr: typeof r.stderr === "string" ? r.stderr : "",
        exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
        timedOut: r.timedOut === true,
        truncated: r.truncated === true,
      };
    }
  }
  const text = textOf(result.content);
  return { success: true, stdout: text, stderr: "", exitCode: 0, timedOut: false, truncated: false };
}

/**
 * Calls an MCP tool and returns its raw output. Connects, calls, disconnects - the same per-call
 * connection the discovery checks use. The caller (toolManager.ts, after a human has approved and
 * scope has been re-checked) owns the AbortSignal: a cancel/disconnect aborts the request, and the
 * server is then responsible for killing its process group. Throws if the server is no longer
 * configured or can't be reached, which toolManager surfaces as a failed execution.
 */
/** `content` is the extra stdin parameter a tool like write_file takes (mcp-servers/tools catalog.py
 * `stdin_param`); left out of the call when undefined. */
export async function callMcpTool(
  serverId: string,
  toolName: string,
  args: string[],
  signal?: AbortSignal,
  content?: string,
  /** Called with each piece of output the tool sends while it runs (mcp-servers/tools sends it as
   * progress notifications). Asking for it is what makes the server send it. */
  onOutput?: (text: string) => void,
): Promise<McpCallResult> {
  const server = configuredServers().servers.find((s) => s.id === serverId);
  if (!server) throw new Error(`MCP server "${serverId}" is no longer configured.`);

  const { client, transport } = openClient(server);
  try {
    await client.connect(transport, { timeout: env.mcpRequestTimeoutMs });
    const result = await client.callTool(
      { name: toolName, arguments: content === undefined ? { args } : { args, content } },
      undefined,
      {
        timeout: env.mcpToolTimeoutMs,
        signal,
        ...(onOutput
          ? {
              onprogress: (progress: { message?: string }) => {
                if (typeof progress.message === "string" && progress.message) onOutput(progress.message);
              },
            }
          : {}),
      },
    );
    return normalizeCallResult(result);
  } catch (err) {
    if (err instanceof StreamableHTTPError && (err.code === 401 || err.code === 403)) {
      throw new Error(`The MCP server "${serverId}" rejected the token (HTTP ${err.code}). Check ${tokenVariable(serverId)}.`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    await client.close().catch(() => {});
  }
}
