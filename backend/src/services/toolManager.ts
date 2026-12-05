import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { runExecutable } from "./toolExecutor.js";
import type { OutputChunk } from "./toolExecutor.js";
import { listMissionIds, readMissionJson, readMissionRecord, writeMissionJson, writeMissionRecord } from "./missionStore.js";
import { ingestExecution } from "./findingsManager.js";
import { getMission, onMissionDeleted } from "./missionManager.js";
import { checkScope } from "./scopeMatcher.js";
import { callMcpTool, getMcpTool } from "./mcpClient.js";
import type { McpTool } from "./mcpClient.js";
import { logActivity } from "./activityLog.js";
import {
  ExecToolDisabledError,
  ExecToolNotFoundError,
  ExecutableUnavailableError,
  ExecutionNotFoundError,
  InvalidToolArgumentsError,
  OutOfScopeError,
  PrivilegedCommandError,
  TooManyConcurrentExecutionsError,
} from "./errors.js";
import type {
  ExecTool,
  ExecToolWithStatus,
  ExecutionRecord,
  ExecutionResult,
  OutputParserKind,
  ToolRequestBody,
} from "../types/execTool.js";

const tools = new Map<string, ExecTool>();
const executions = new Map<string, ExecutionRecord>();
const runningControllers = new Map<string, AbortController>();
/** stdin content for a pending execution, keyed by execution id — kept out of ExecutionRecord so
 * potentially large/sensitive write_file content doesn't linger in the (listable) history. */
const pendingStdin = new Map<string, string>();

const MAX_HISTORY = 200;
const EXECUTIONS_FILE = "executions.json";

// A deleted mission's executions must stop returning from listExecutions/getExecution, and a
// still-running one must actually be aborted - otherwise its eventual persistExecutions() call
// would recreate the directory deleteMission() just removed. See missionManager.ts#onMissionDeleted.
onMissionDeleted((missionId) => {
  for (const [id, record] of executions) {
    if (record.missionId !== missionId) continue;
    runningControllers.get(id)?.abort();
    runningControllers.delete(id);
    pendingStdin.delete(id);
    outputStored.delete(id);
    executions.delete(id);
  }
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Not mission-scoped (tools are global, unlike executions) - one shared file, not under
 * data/missions/, so it doesn't go through missionStore.ts's per-mission helpers. */
const TOOL_OVERRIDES_FILE = path.resolve(__dirname, "../../data/tools/overrides.json");

export function registerExecTool(tool: ExecTool): void {
  tools.set(tool.id, tool);
  invalidateStatusCache();
}

export function getExecTool(id: string): ExecTool | undefined {
  return tools.get(id);
}

export function listExecTools(): ExecTool[] {
  return [...tools.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Persists every registered tool's current `enabled` value as a flat {toolId: boolean} map -
 * simpler than a sparse diff against the builtin defaults, and the file is tiny either way. */
async function persistToolOverrides(): Promise<void> {
  const overrides: Record<string, boolean> = {};
  for (const tool of tools.values()) overrides[tool.id] = tool.enabled;
  await mkdir(path.dirname(TOOL_OVERRIDES_FILE), { recursive: true });
  await writeFile(TOOL_OVERRIDES_FILE, `${JSON.stringify(overrides, null, 2)}\n`, "utf-8");
}

/** Applies any previously saved enable/disable overrides on top of the just-registered builtin
 * tools. Call once at startup, after every registerExecTool() call. Missing file (nothing toggled
 * yet) or malformed JSON are both treated as "no overrides" rather than a startup failure. */
export async function loadToolOverridesFromDisk(): Promise<void> {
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
    console.warn(`[tools] ignoring malformed overrides file at ${TOOL_OVERRIDES_FILE}`);
    return;
  }
  if (!overrides || typeof overrides !== "object") return;
  for (const [id, enabled] of Object.entries(overrides as Record<string, unknown>)) {
    if (typeof enabled !== "boolean") continue;
    const tool = tools.get(id);
    if (tool) tool.enabled = enabled;
  }
  invalidateStatusCache();
}

/** Runtime enable/disable toggle for a registered tool - persisted so it survives a restart. */
export async function setToolEnabled(id: string, enabled: boolean): Promise<ExecTool> {
  const tool = tools.get(id);
  if (!tool) throw new ExecToolNotFoundError(id);
  tool.enabled = enabled;
  invalidateStatusCache();
  await persistToolOverrides();
  return tool;
}

/** Every existing binary that `executable` could refer to: an absolute path is just itself; a bare
 * name expands to all its PATH matches (`which -a`) plus a few common user-local bin dirs a Go /
 * MissionDiscovery install lands in (~/.local/bin, ~/go/bin). Those extras matter because a service
 * launched outside a login shell - e.g. from an IDE - often has a narrower PATH that omits them, so
 * the genuine binary can be installed and working yet invisible to a plain `which`. */
function executableCandidates(executable: string): string[] {
  if (path.isAbsolute(executable)) return existsSync(executable) ? [executable] : [];
  const which = spawnSync("which", ["-a", executable], { encoding: "utf-8" });
  const onPath =
    which.status === 0 ? which.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const userBins = [".local/bin", "go/bin", ".local/go/bin"].map((d) => path.join(homedir(), d, executable));
  return [...new Set([...onPath, ...userBins])].filter((p) => existsSync(p));
}

/** Resolves a tool to the absolute path of its genuine binary. Without an identitySignature that's
 * simply the first candidate that exists (preserving the old first-on-PATH behaviour); with one, the
 * first candidate whose version output matches - so e.g. MissionDiscovery httpx in ~/.local/bin is
 * chosen even when python-httpx sits earlier on PATH. Undefined when nothing qualifies. */
function resolveToolExecutable(tool: ExecTool): string | undefined {
  const candidates = executableCandidates(tool.executable);
  if (!tool.identitySignature) return candidates[0];
  return candidates.find((candidate) => matchesIdentity(tool, probeVersionOutput(tool, candidate)));
}

const VERSION_PROBE_TIMEOUT_MS = 3000;

/** Runs `<executable> <tool.versionFlag>` and returns its combined stdout+stderr with ANSI colour
 * codes stripped, or "" when there's no versionFlag / it errors. Best-effort - a nonzero exit or
 * timeout just yields whatever text came back (often still identifying), see ExecTool.versionFlag's
 * doc comment on why some tools (whois, nslookup) never get a flag here at all. */
function probeVersionOutput(tool: ExecTool, resolvedPath: string): string {
  if (!tool.versionFlag) return "";
  const result = spawnSync(resolvedPath, [tool.versionFlag], {
    encoding: "utf-8",
    timeout: VERSION_PROBE_TIMEOUT_MS,
    input: "",
  });
  // eslint-disable-next-line no-control-regex
  return `${result.stdout || ""}\n${result.stderr || ""}`.replace(/\[[0-9;]*m/g, "");
}

/** A human-readable version from a probe: the first semver-ish token if present (so multi-line
 * banners like MissionDiscovery's collapse to just "v1.10.0"), else the first non-empty line. */
function versionFromProbe(output: string): string | undefined {
  const semver = output.match(/v?\d+\.\d+(?:\.\d+)?[\w.-]*/)?.[0];
  if (semver) return semver;
  return output
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
}

/** True unless the tool declares an identitySignature its resolved binary's version output fails to
 * match - the guard against a same-named unrelated program on PATH (see ExecTool.identitySignature). */
function matchesIdentity(tool: ExecTool, probeOutput: string): boolean {
  if (!tool.identitySignature) return true;
  return new RegExp(tool.identitySignature, "i").test(probeOutput);
}

/** Cached result of the last listExecToolsWithStatus() probe pass. Probing is expensive (~20 tools
 * up to two spawnSync each, including 3s version timeouts), and the endpoint is polled on every
 * tool-view load plus every scan preview, so a short TTL turns a ~dozens-of-millisecond blocking
 * spawn burst per request into one burst per TTL window. TTL is deliberately short: a tool shipped
 * or updated mid-session shows up within one window without a server restart. */
const STATUS_CACHE_TTL_MS = 10_000;
let statusCache: { at: number; tools: ExecToolWithStatus[] } | undefined;

/** Drop the cached status list - called whenever the tool roster or a tool's `enabled` flag
 * changes, so a toggle / re-register / override-reload is visible immediately rather than stale for
 * the rest of the TTL window. */
function invalidateStatusCache(): void {
  statusCache = undefined;
}

/** Checks every registered tool's executable against PATH — mirrors agentManager's model-availability
 * check. resolveToolExecutable already applies the identity signature, so a resolved path is by
 * definition the genuine tool; a wrong same-named program (e.g. python-httpx instead of
 * MissionDiscovery httpx) resolves to nothing and reports unavailable rather than "available but
 * every run fails". Cached for STATUS_CACHE_TTL_MS and invalidated on any roster/enabled change -
 * see statusCache above. */
export function listExecToolsWithStatus(): ExecToolWithStatus[] {
  if (statusCache && Date.now() - statusCache.at < STATUS_CACHE_TTL_MS) {
    return statusCache.tools;
  }
  const tools = listExecTools().map((tool): ExecToolWithStatus => {
    const resolvedPath = resolveToolExecutable(tool);
    if (!resolvedPath) {
      return { ...tool, availability: "unavailable", resolvedPath: undefined, version: undefined };
    }
    return { ...tool, availability: "available", resolvedPath, version: versionFromProbe(probeVersionOutput(tool, resolvedPath)) };
  });
  statusCache = { at: Date.now(), tools };
  return tools;
}

/** Resolves `p` to its real (symlink-free) absolute path. `p` itself may not exist yet (e.g. a
 * write_file target that hasn't been created) - falls back to the nearest existing ancestor's
 * real path plus the remaining, not-yet-created suffix, so a symlinked ancestor directory is still
 * followed even though the leaf itself can't be realpath'd directly. */
function realOrNearestPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return p; // reached the filesystem root without finding anything real
    return path.join(realOrNearestPath(parent), path.basename(p));
  }
}

/** True if `candidate`, resolved against `base` with every symlink on both sides followed, stays
 * within `base`'s own real location. Following symlinks (not just a lexical path.resolve) closes
 * the bypass where a symlink planted inside the workspace points outside it - read_file/grep/find
 * would otherwise happily follow it to wherever it really points. `realBase` is the caller's
 * already-resolved `realOrNearestPath(base)` - `base` is always env.workspaceRoot, a constant
 * across a whole validateArguments call, so resolving it once there (not per argument here) avoids
 * repeating the same realpathSync ancestor walk for every path-like argument. */
function isPathContained(base: string, realBase: string, candidate: string): boolean {
  const resolved = path.resolve(base, candidate);
  const realResolved = realOrNearestPath(resolved);
  const relative = path.relative(realBase, realResolved);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// ".." is deliberately included even though it contains no "/" - `ls ..` (a bare ".." argv
// element) previously slipped past this check entirely and listed the workspace's parent
// directory. isPathContained correctly rejects it once looksLikePath actually flags it. A leading
// "~" is deliberately NOT included here - validateArguments rejects it outright before this is
// ever called, so a "~" branch here would be dead code at its only call site.
function looksLikePath(arg: string): boolean {
  return arg.includes("/") || arg === "." || arg === "..";
}

function validateArguments(tool: ExecTool, args: string[]): void {
  if (tool.allowedArguments?.length) {
    const patterns = tool.allowedArguments.map((p) => new RegExp(p));
    for (const arg of args) {
      if (!patterns.some((re) => re.test(arg))) {
        throw new InvalidToolArgumentsError(`Argument "${arg}" is not allowed for tool "${tool.id}"`);
      }
    }
  }

  // Resolved once per call, not once per argument - base (env.workspaceRoot) never changes within
  // a single validateArguments call, so repeating the realpathSync ancestor walk per argument was
  // wasted I/O for tools invoked with several path-like arguments.
  const realBase = realOrNearestPath(env.workspaceRoot);

  for (const arg of args) {
    // "~" is never expanded by this check (path.resolve treats it as a literal directory name,
    // not shell tilde-expansion), so evaluating it for containment would be actively misleading -
    // it would resolve to a harmless-looking path *inside* the workspace while a tool that does
    // its own shell expansion (bash -c "cat ~/...", git) reads the real home directory instead.
    // Reject outright rather than pretend to have checked it.
    if (arg.startsWith("~")) {
      throw new InvalidToolArgumentsError(
        `Argument "${arg}" starts with "~" - this isn't expanded by the workspace containment ` +
          "check, and may be expanded differently (or not at all) by the tool itself. Use an " +
          "absolute or workspace-relative path instead.",
      );
    }
    if (looksLikePath(arg) && !isPathContained(env.workspaceRoot, realBase, arg)) {
      throw new InvalidToolArgumentsError(
        `Argument "${arg}" resolves outside the workspace root (${env.workspaceRoot})`,
      );
    }
  }
}

function buildResolvedCommand(tool: ExecTool, args: string[]): string {
  return [tool.executable, ...tool.defaultArguments, ...args].join(" ");
}

/** Matches privilege-escalation verbs as a whole word, case-insensitively (so SUDO/Sudo/Doas/PkExec
 * can't slip past an exact-case check), wherever they appear in the resolved command - covers both a
 * tool whose own executable is one of these and a shell tool (bash -c "...") that invokes one inside
 * its command string. `setsid` is included because it detaches the child into a new process group and
 * session, escaping the whole-tree kill toolExecutor now performs on cancel/timeout (see A4) - a
 * setsid-wrapped escalation would survive cancellation. `env` is deliberately NOT listed: an
 * env-wrapped escalation (`env PATH=... sudo ...`) still contains the verb itself, so the /i verb
 * match already catches it, and a bare `env VAR=x cmd` is legitimate. */
const PRIVILEGED_VERBS = new Set(["sudo", "doas", "pkexec", "su", "setsid"]);

/** Whether any word of the command, by itself or as the last part of a path (/usr/bin/sudo), is an
 * escalation verb. Split on whitespace and shell punctuation; a URL is never a command, so
 * `curl https://host/su/` or `.../admin/sudo` no longer trips the check. */
function invokesPrivilegedCommand(resolvedCommand: string): boolean {
  return resolvedCommand
    .split(/[\s;&|()`'"<>$]+/)
    .filter((word) => word && !word.includes("://"))
    .some((word) => PRIVILEGED_VERBS.has((word.split("/").pop() ?? "").toLowerCase()));
}

/** Every process is spawned via toolExecutor without a TTY or a way to answer a password prompt
 * (see runExecutable in toolExecutor.ts), so a privileged command can never succeed here — it
 * would just hang until its timeout. Rejecting upfront avoids burning that timeout and gives the
 * agent an actionable reason instead of an inscrutable "a terminal is required" stderr it might
 * otherwise retry against. */
function assertNotPrivileged(resolvedCommand: string): void {
  if (invokesPrivilegedCommand(resolvedCommand)) {
    throw new PrivilegedCommandError(resolvedCommand);
  }
}

/** Caps history per mission (not globally) — each mission's execution log is independent. */
function trimHistory(missionId: string): void {
  const missionRecords = [...executions.values()].filter((r) => r.missionId === missionId);
  if (missionRecords.length <= MAX_HISTORY) return;
  // Only settled records are history: dropping a pending one would strand the task waiting on it
  // (and leak its stdin), dropping a running one would orphan its process's controller entry.
  const settledOldestFirst = missionRecords
    .filter((r) => r.status !== "pending_confirmation" && r.status !== "running")
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const record of settledOldestFirst.slice(0, missionRecords.length - MAX_HISTORY)) {
    executions.delete(record.id);
  }
}

function missionExecutions(missionId: string): ExecutionRecord[] {
  return [...executions.values()].filter((r) => r.missionId === missionId).sort((a, b) => b.createdAt - a.createdAt);
}

/** A finished run's output lives in execution-output/<id>.json, written once; executions.json keeps
 * the record with `outputStored` in its place. Before this, every status change on any execution
 * rewrote the full stdout/stderr of every run the mission had ever made. */
const OUTPUT_DIR = "execution-output";
type ExecutionOutput = Pick<ExecutionResult, "stdout" | "stderr" | "parsedOutput">;
type StoredExecutionRecord = ExecutionRecord & { outputStored?: boolean };
const outputStored = new Set<string>();

function hasOutput(result: ExecutionResult | undefined): result is ExecutionResult {
  return !!result && (result.stdout !== "" || result.stderr !== "" || result.parsedOutput !== undefined);
}

function toStored(record: ExecutionRecord): StoredExecutionRecord {
  if (!outputStored.has(record.id) || !record.result) return record;
  const { stdout: _stdout, stderr: _stderr, parsedOutput: _parsed, ...rest } = record.result;
  return { ...record, result: { ...rest, stdout: "", stderr: "" }, outputStored: true };
}

async function persistExecutions(missionId: string): Promise<void> {
  const records = missionExecutions(missionId);
  // Output first, so the index never points at a file that isn't there yet. Only settled runs: a
  // running one's result isn't final.
  const settled = records.filter((r) => !outputStored.has(r.id) && r.status !== "running" && r.status !== "pending_confirmation" && hasOutput(r.result));
  await Promise.all(
    settled.map(async (r) => {
      const { stdout, stderr, parsedOutput } = r.result!;
      await writeMissionRecord(missionId, OUTPUT_DIR, r.id, { stdout, stderr, parsedOutput } satisfies ExecutionOutput);
      outputStored.add(r.id);
    }),
  );
  await writeMissionJson(missionId, EXECUTIONS_FILE, records.map(toStored));
}

/** Hydrates the in-memory execution history from disk — called once at server startup so history
 * survives a restart instead of only being written-through from that point on. */
export async function loadExecutionsFromDisk(): Promise<void> {
  const missionIds = await listMissionIds();
  for (const missionId of missionIds) {
    const records = await readMissionJson<StoredExecutionRecord>(missionId, EXECUTIONS_FILE);
    for (const stored of records) {
      const { outputStored: wasStored, ...record } = stored;
      if (wasStored && record.result) {
        const output = await readMissionRecord<ExecutionOutput>(missionId, OUTPUT_DIR, record.id);
        if (output) {
          record.result = { ...record.result, ...output };
          outputStored.add(record.id);
        } else {
          record.result = { ...record.result, stderr: "(The saved output for this run is missing.)" };
        }
      }
      executions.set(record.id, recoverInterruptedExecution(record));
    }
  }
}

function failedResult(message: string): ExecutionResult {
  return { stdout: "", stderr: message, exitCode: null, executionTimeMs: 0, success: false, timedOut: false, cancelled: false, truncated: false };
}

/** Nothing survives a restart but the record itself: a "running" one has no process or controller
 * any more (it would stay "running" forever), and a pending one that carried stdin has lost that
 * content (kept out of the record on purpose, see pendingStdin) - confirming it would truncate its
 * target file to nothing. Both settle as failed, which pauses any waiting task for human guidance. */
function recoverInterruptedExecution(record: ExecutionRecord): ExecutionRecord {
  const interrupted = record.status === "running";
  const lostStdin = record.status === "pending_confirmation" && / \(stdin: \d+ bytes\)$/.test(record.resolvedCommand);
  if (!interrupted && !lostStdin) return record;
  record.status = "failed";
  record.finishedAt = Date.now();
  record.result = failedResult(
    interrupted
      ? "The backend restarted while this was running - the outcome is unknown."
      : "The backend restarted before this was confirmed, and its stdin content was lost.",
  );
  return record;
}

function applyParser(parser: OutputParserKind, stdout: string): unknown {
  if (parser === "lines") {
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }
  if (parser === "json") {
    try {
      return JSON.parse(stdout);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Agent-controlled argv can carry ANSI escapes and newlines - harmless to the argv-based spawn, but
 * able to forge or hide lines in the server log. */
function loggable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f]/g, " ");
}

async function runRecord(
  record: ExecutionRecord,
  tool: ExecTool,
  stdin: string | undefined,
  onOutput?: (chunk: OutputChunk) => void,
  onStarted?: (record: ExecutionRecord) => void,
): Promise<ExecutionRecord> {
  // Global cap on real OS processes spawned at once, shared across every caller (manual requests,
  // Orchestrator tasks, Scan Profiles) since they all reach this one chokepoint - runningControllers
  // already tracks exactly "processes currently spawned", so it doubles as the live count with no
  // separate counter needed. Not a queue: the record is left untouched at pending_confirmation
  // (nothing was spent) so the human can just confirm again once a slot frees up.
  if (runningControllers.size >= env.maxConcurrentExecutions) {
    throw new TooManyConcurrentExecutionsError(env.maxConcurrentExecutions);
  }

  pendingStdin.delete(record.id);
  record.status = "running";
  record.startedAt = Date.now();
  // On disk too, so a crash mid-run can't leave this looking re-confirmable after a restart.
  void persistExecutions(record.missionId).catch((err) => console.error("[tools] persist failed:", err));

  const controller = new AbortController();
  runningControllers.set(record.id, controller);
  onStarted?.(record);

  const result = await runExecutable({
    // Run the identity-resolved absolute path (e.g. MissionDiscovery httpx in ~/.local/bin), not the
    // bare name the OS would resolve off PATH - which might be a wrong same-named program. Falls back
    // to the bare name only if resolution just failed (requestExecution already validated it).
    executable: resolveToolExecutable(tool) ?? tool.executable,
    args: [...tool.defaultArguments, ...record.arguments],
    cwd: record.cwd,
    timeoutMs: tool.timeout,
    stdin,
    signal: controller.signal,
    onOutput,
  });

  runningControllers.delete(record.id);
  result.parsedOutput = applyParser(tool.parser, result.stdout);

  record.finishedAt = Date.now();
  record.result = result;
  record.status = result.cancelled ? "cancelled" : result.success ? "completed" : "failed";

  console.log(
    `[tools] ${record.status}: ${loggable(record.resolvedCommand)} (exit ${result.exitCode}, ${result.executionTimeMs}ms)`,
  );

  // Execution -> Parser -> Findings Engine -> Mission Findings. A parsing failure must never
  // break the actual tool-execution flow, hence the isolated try/catch (ingestExecution itself
  // already never throws, but this stays defensive against future changes there).
  try {
    await ingestExecution(record);
  } catch (err) {
    console.error(`[tools] findings ingestion failed for execution "${record.id}":`, err);
  }

  await persistExecutions(record.missionId);
  return record;
}

/**
 * Runs an already-approved MCP tool execution: calls the tool server (services/mcpClient.ts) instead
 * of spawning a local process, then settles the record exactly like runRecord - findings ingestion,
 * history and all. No local process means no local path/executable concern (the server owns its own
 * filesystem), but it still counts against the concurrency cap, registers an AbortController so a
 * cancel/disconnect reaches the in-flight call, and feeds ingestExecution the raw output the parsers
 * need. See "Knowledge base and MCP" in DEVELOPMENT.md.
 */
async function runMcpRecord(record: ExecutionRecord, onStarted?: (record: ExecutionRecord) => void): Promise<ExecutionRecord> {
  if (!record.mcp) throw new InvalidToolArgumentsError(`Execution "${record.id}" is not an MCP execution`);
  if (runningControllers.size >= env.maxConcurrentExecutions) {
    throw new TooManyConcurrentExecutionsError(env.maxConcurrentExecutions);
  }
  // Content is only ever in memory (see pendingStdin). A record that needs it but has none left would
  // write an empty file, so it fails instead.
  const content = pendingStdin.get(record.id);
  pendingStdin.delete(record.id);
  const lostContent = content === undefined && STDIN_MARKER.test(record.resolvedCommand);

  record.status = "running";
  record.startedAt = Date.now();
  void persistExecutions(record.missionId).catch((err) => console.error("[tools] persist failed:", err));

  const controller = new AbortController();
  runningControllers.set(record.id, controller);
  // The confirm route answers on this, as for a local process - without it an approved MCP call
  // would hold the HTTP request open until the server finished.
  onStarted?.(record);
  const started = Date.now();
  let result: ExecutionResult;
  try {
    if (lostContent) throw new Error("This write's content is no longer held in memory, so nothing was written.");
    const call = await callMcpTool(record.mcp.serverId, record.mcp.toolName, record.arguments, controller.signal, content);
    result = {
      stdout: call.stdout,
      stderr: call.stderr,
      exitCode: call.exitCode,
      executionTimeMs: Date.now() - started,
      success: call.success,
      timedOut: call.timedOut,
      cancelled: false,
      truncated: call.truncated,
    };
  } catch (err) {
    const cancelled = controller.signal.aborted;
    result = failedResult(
      cancelled ? "The execution was cancelled." : err instanceof Error ? err.message : "The MCP tool call failed.",
    );
    result.cancelled = cancelled;
  } finally {
    runningControllers.delete(record.id);
  }

  // Parsed under the MCP tool's own name (e.g. "nmap"), not the "<server>.nmap" catalog id - see
  // findingsManager.ts#ingestExecution and parsers/index.ts.
  result.parsedOutput = applyParser("text", result.stdout);
  record.finishedAt = Date.now();
  record.result = result;
  record.status = result.cancelled ? "cancelled" : result.success ? "completed" : "failed";

  console.log(
    `[tools] ${record.status} (mcp): ${loggable(record.resolvedCommand)} (exit ${result.exitCode}, ${result.executionTimeMs}ms)`,
  );

  try {
    await ingestExecution(record);
  } catch (err) {
    console.error(`[tools] findings ingestion failed for execution "${record.id}":`, err);
  }

  await persistExecutions(record.missionId);
  return record;
}

/** Tools that only touch the local workspace and can never reach a target over the network - mission
 * scope has nothing to say about them. Without this, any mission with a scope allowlist (and the
 * Director refuses to start without one) rejected every read_file/write_file/grep with "no
 * identifiable target", and a filename like `notes.example.org.txt` read as an out-of-scope host.
 * MCP tools are deliberately never listed here: a tool on a scanning host reaches targets over the
 * network by definition, so it always goes through the full scope check (see checkExecutionScope). */
const LOCAL_ONLY_TOOL_IDS = new Set(["read_file", "write_file", "list_directory", "search_files", "grep"]);

/** The tool server's workspace tools, by their name on the server: they only touch the scanning host's
 * workspace (the server confines their paths), so scope has nothing to say about them either. This is
 * 8Rack's list, not anything a server claims - a server could still name another tool "grep", but the
 * server is one the operator configured. Only these names get it with stdin content (write_file). */
export const WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set(["read_file", "write_file", "list_directory", "search_files", "grep"]);
const STDIN_TOOL_NAMES = new Set(["write_file"]);
const STDIN_MARKER = / \(stdin: \d+ bytes\)$/;

/**
 * Best-effort mission scope check (see scopeMatcher.ts's module doc comment for why argv has no
 * reliable "target"). Three outcomes for the confirming human: a clear violation blocks outright
 * (thrown); nothing target-shaped found in the arguments is only a silent pass when no *strict*
 * (non-empty) `scope` allowlist is configured - under a strict allowlist, "we can't tell what this
 * targets" is exactly the case that allowlist exists to catch, so it blocks too; anything else
 * returns a human-readable warning string (or undefined for a clean, checked, in-scope target) to
 * attach to the execution record. A mission that can't be resolved (deleted, malformed id, or
 * simply doesn't exist yet) can't have its scope checked at all - previously this failed silently
 * with no trace; now it always surfaces as a warning rather than looking identical to "no scope
 * configured".
 */
async function checkExecutionScope(missionId: string, toolId: string, args: string[]): Promise<string | undefined> {
  if (LOCAL_ONLY_TOOL_IDS.has(toolId)) return undefined;
  const mcpName = getMcpTool(toolId)?.toolName;
  if (mcpName !== undefined && WORKSPACE_TOOL_NAMES.has(mcpName)) return undefined;

  let mission;
  try {
    mission = await getMission(missionId);
  } catch (err) {
    console.warn(`[tools] could not load mission "${missionId}" for scope check:`, err);
  }
  if (!mission) {
    return "Mission scope could not be checked - the mission record could not be loaded.";
  }

  const verdict = checkScope(mission.scope, mission.outOfScope, args);
  if (verdict.verdict === "out_of_scope") {
    await logActivity(missionId, "scope_blocked", `Execution blocked - target(s) outside scope: ${verdict.offending.join(", ")}`, {
      offending: verdict.offending,
    });
    throw new OutOfScopeError(verdict.offending);
  }
  if (verdict.verdict === "unknown") {
    if (mission.scope?.length) {
      await logActivity(
        missionId,
        "scope_blocked",
        "Execution blocked - no identifiable target found and a strict scope allowlist is configured",
      );
      throw new OutOfScopeError(["(no identifiable target found in this command's arguments)"]);
    }
    return "Could not identify a target in this command's arguments - mission scope was not checked.";
  }
  return undefined;
}

/**
 * Validates and parks an MCP tool request as `pending_confirmation` - the same approval gate a local
 * tool goes through, so the model-asks/human-approves/then-it-runs flow is identical. No local path
 * containment or executable resolution (the scanning host owns its own filesystem and binaries), but
 * the scope check still runs, keyed on the arguments. The approval gate is 8Rack's - the server can't
 * tell an approved call from an unapproved one - and a tool whose approval switch is off is confirmed
 * by the Orchestrator instead of a human (orchestrator.ts#runWithoutAsking).
 */
async function requestMcpExecution(body: ToolRequestBody, mcpTool: McpTool): Promise<ExecutionRecord> {
  if (!mcpTool.enabled) throw new ExecToolDisabledError(mcpTool.id);
  if (!Array.isArray(body.arguments) || body.arguments.some((a) => typeof a !== "string")) {
    throw new InvalidToolArgumentsError("arguments must be an array of strings");
  }

  // Only write_file takes content; anything else sent with stdin has it dropped, as the server would.
  const stdin = STDIN_TOOL_NAMES.has(mcpTool.toolName) ? body.stdin : undefined;
  const resolvedCommand =
    [`[mcp:${mcpTool.serverId}]`, mcpTool.toolName, ...body.arguments].join(" ") +
    (stdin !== undefined ? ` (stdin: ${Buffer.byteLength(stdin, "utf-8")} bytes)` : "");
  assertNotPrivileged(resolvedCommand);
  const scopeWarning = await checkExecutionScope(body.missionId, mcpTool.id, body.arguments);

  const record: ExecutionRecord = {
    id: randomUUID(),
    missionId: body.missionId,
    toolId: mcpTool.id,
    agentId: body.agentId,
    arguments: body.arguments,
    resolvedCommand,
    cwd: `scanning host (${mcpTool.serverId})`,
    status: "pending_confirmation",
    createdAt: Date.now(),
    scopeWarning,
    mcp: { serverId: mcpTool.serverId, toolName: mcpTool.toolName },
  };
  executions.set(record.id, record);
  if (stdin !== undefined) pendingStdin.set(record.id, stdin);
  trimHistory(record.missionId);
  await persistExecutions(record.missionId);

  console.log(`[tools] requested (mcp): ${loggable(record.resolvedCommand)} (execution ${record.id})`);
  return record;
}

/**
 * Validates and registers a tool request. If the tool doesn't require confirmation it runs
 * immediately; otherwise it's parked as `pending_confirmation` until confirmExecution() is
 * called. Every built-in tool currently requires confirmation, so the immediate-run branch is
 * inactive today — it exists as the "human approval for selected tools" hook for when per-tool
 * confirmation gets loosened later.
 */
export async function requestExecution(body: ToolRequestBody): Promise<ExecutionRecord> {
  // An MCP tool id ("<server>.<tool>") runs on a tool server, not as a local process - same approval
  // gate, scope check and history, different execution. Checked first so it never falls through to
  // the local-tool "not found" path below.
  const mcpTool = getMcpTool(body.tool);
  if (mcpTool) return requestMcpExecution(body, mcpTool);

  const tool = tools.get(body.tool);
  if (!tool) throw new ExecToolNotFoundError(body.tool);
  if (!tool.enabled) throw new ExecToolDisabledError(tool.id);

  if (!Array.isArray(body.arguments) || body.arguments.some((a) => typeof a !== "string")) {
    throw new InvalidToolArgumentsError("arguments must be an array of strings");
  }
  validateArguments(tool, body.arguments);

  // Refuse if the executable is missing, or only resolves to the wrong same-named program (identity
  // mismatch) - running it would just fail on flags it doesn't have, with a confusing error.
  if (!resolveToolExecutable(tool)) {
    throw new ExecutableUnavailableError(tool.id, tool.executable);
  }

  // stdin content itself is deliberately never persisted into the record (see pendingStdin's own
  // doc comment above) - but a confirming human should still see *that* content is about to be
  // piped in and roughly how much, rather than a resolved command that looks identical to a
  // no-content run. A byte count is a reasonable middle ground: enough for the human to sanity
  // check ("that's way more than I expected") without the potentially large/sensitive content
  // itself ever landing in the (listable, persisted) execution history.
  const resolvedCommand =
    buildResolvedCommand(tool, body.arguments) +
    (body.stdin !== undefined ? ` (stdin: ${Buffer.byteLength(body.stdin, "utf-8")} bytes)` : "");
  assertNotPrivileged(resolvedCommand);

  const scopeWarning = await checkExecutionScope(body.missionId, tool.id, body.arguments);

  const record: ExecutionRecord = {
    id: randomUUID(),
    missionId: body.missionId,
    toolId: tool.id,
    agentId: body.agentId,
    arguments: body.arguments,
    resolvedCommand,
    cwd: env.workspaceRoot,
    status: "pending_confirmation",
    createdAt: Date.now(),
    scopeWarning,
  };
  executions.set(record.id, record);
  trimHistory(record.missionId);
  await persistExecutions(record.missionId);

  console.log(`[tools] requested: ${loggable(record.resolvedCommand)} (execution ${record.id})`);

  if (!tool.requiresConfirmation) {
    return runRecord(record, tool, body.stdin);
  }
  if (body.stdin !== undefined) pendingStdin.set(record.id, body.stdin);
  return record;
}

/** Execution ids with a confirm currently past its status check - see confirmExecution. */
const confirmingExecutions = new Set<string>();

/** `onStarted` fires once the process is spawned, past every check that can refuse the confirm - so a
 * caller can answer the HTTP request then and let the run finish in the background.
 * `refuseScopeWarning` is for a confirm no human looked at (orchestrator.ts#runWithoutAsking): a scope
 * check that only produced a warning (mission not loadable, no target under no allowlist) is something
 * a human should see, so the confirm is refused and the record stays pending for one. */
export async function confirmExecution(
  id: string,
  onOutput?: (chunk: OutputChunk) => void,
  onStarted?: (record: ExecutionRecord) => void,
  options: { refuseScopeWarning?: boolean } = {},
): Promise<ExecutionRecord> {
  const record = executions.get(id);
  if (!record) throw new ExecutionNotFoundError(id);
  if (record.status !== "pending_confirmation" || confirmingExecutions.has(id)) {
    throw new InvalidToolArgumentsError(`Execution "${id}" is not pending confirmation (status: ${record.status})`);
  }

  // An MCP execution runs on the tool server, not a local process. Same confirm-time scope re-check
  // and double-confirm guard as a local tool, then runMcpRecord calls the server. Live stdout
  // streaming (onOutput) isn't available over MCP, so only the final result lands; onStarted still
  // fires once the call is under way.
  if (record.mcp) {
    confirmingExecutions.add(id);
    try {
      record.scopeWarning = await checkExecutionScope(record.missionId, record.toolId, record.arguments);
      if (record.status !== "pending_confirmation" || !executions.has(id)) {
        throw new InvalidToolArgumentsError(`Execution "${id}" is not pending confirmation (status: ${record.status})`);
      }
      if (options.refuseScopeWarning && record.scopeWarning) {
        throw new InvalidToolArgumentsError(`Not run without approval - the scope check needs a human: ${record.scopeWarning}`);
      }
      return await runMcpRecord(record, onStarted);
    } finally {
      confirmingExecutions.delete(id);
    }
  }

  const tool = tools.get(record.toolId);
  if (!tool) throw new ExecToolNotFoundError(record.toolId);

  // The record stays pending_confirmation across the scope re-check's await below, so without this
  // a double-clicked Approve could run the command twice.
  confirmingExecutions.add(id);
  try {
    // Re-check mission scope at confirm time too - the mission's scope could have been edited (or
    // the mission deleted) in the window between request and confirm, and this is the last point
    // before the command actually runs. A now-out-of-scope target throws and leaves the execution
    // parked at pending_confirmation for the human to explicitly reject.
    record.scopeWarning = await checkExecutionScope(record.missionId, record.toolId, record.arguments);

    // A reject or a mission delete that landed during that await wins - nothing has run yet.
    if (record.status !== "pending_confirmation" || !executions.has(id)) {
      throw new InvalidToolArgumentsError(`Execution "${id}" is not pending confirmation (status: ${record.status})`);
    }

    // Not removed from pendingStdin until runRecord is past its concurrency check: a rejected
    // confirm leaves the record pending for a retry, and retrying write_file with its content gone
    // would truncate the target file to nothing.
    return await runRecord(record, tool, pendingStdin.get(id), onOutput, onStarted);
  } finally {
    confirmingExecutions.delete(id);
  }
}

export function rejectExecution(id: string): ExecutionRecord {
  const record = executions.get(id);
  if (!record) throw new ExecutionNotFoundError(id);
  if (record.status !== "pending_confirmation") {
    throw new InvalidToolArgumentsError(`Execution "${id}" is not pending confirmation (status: ${record.status})`);
  }
  pendingStdin.delete(id);
  record.status = "rejected";
  record.finishedAt = Date.now();
  // Fire-and-forget: rejectExecution stays synchronous (its route calls it inline), and a local
  // JSON write lagging by a tick is harmless here - see persistExecutions/DEVELOPMENT.md.
  void persistExecutions(record.missionId).catch((err) => console.error("[tools] persist failed:", err));
  return record;
}

export function cancelExecution(id: string): ExecutionRecord {
  const record = executions.get(id);
  if (!record) throw new ExecutionNotFoundError(id);
  const controller = runningControllers.get(id);
  if (!controller) {
    throw new InvalidToolArgumentsError(`Execution "${id}" is not running (status: ${record.status})`);
  }
  controller.abort();
  return record;
}

/** Aborts every running process - called on backend shutdown. toolExecutor spawns each tool as its
 * own detached process group so a cancel can reach its whole tree, which also means a signal to the
 * backend no longer reaches them on its own: without this they'd outlive it as orphans. */
export function abortAllExecutions(): void {
  for (const controller of runningControllers.values()) controller.abort();
}

export function getExecution(id: string): ExecutionRecord | undefined {
  return executions.get(id);
}

export function listExecutions(missionId: string): ExecutionRecord[] {
  return missionExecutions(missionId);
}
