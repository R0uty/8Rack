import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { listMissionIds, readMissionJson, readMissionRecord, writeMissionJson, writeMissionRecord } from "./missionStore.js";
import { ingestExecution } from "./findingsManager.js";
import { getMission, onMissionDeleted } from "./missionManager.js";
import { checkScope } from "./scopeMatcher.js";
import { callMcpTool, getMcpTool, listMcpTools, offlineServerFor } from "./mcpClient.js";
import type { McpTool } from "./mcpClient.js";
import { logActivity } from "./activityLog.js";
import {
  ExecToolDisabledError,
  ExecToolNotFoundError,
  McpServerOfflineError,
  ExecutionNotFoundError,
  InvalidToolArgumentsError,
  OutOfScopeError,
  PrivilegedCommandError,
  TooManyConcurrentExecutionsError,
} from "./errors.js";
import type { ExecutionRecord, ExecutionResult, ToolRequestBody } from "../types/execution.js";
import { toolNamesWhere } from "./toolProfiles.js";
import { publishMission } from "./missionEvents.js";
import { EXECUTION_LIFECYCLE, moveTo, recoverInterrupted } from "./statusLifecycle.js";

const executions = new Map<string, ExecutionRecord>();
const runningControllers = new Map<string, AbortController>();
/** stdin content for a pending execution, keyed by execution id — kept out of ExecutionRecord so
 * potentially large/sensitive write_file content doesn't linger in the (listable) history. */
const pendingStdin = new Map<string, string>();
/** The most write_file content kept in memory for requests waiting on a human. Past it, the oldest
 * such request fails (evictPendingStdin): a request nobody approves or rejects otherwise held its
 * content until the mission was deleted or the backend restarted. */
export const MAX_PENDING_STDIN_BYTES = 16 * 1024 * 1024;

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

/** Matches privilege-escalation verbs as a whole word, case-insensitively (so SUDO/Sudo/Doas/PkExec
 * can't slip past an exact-case check), wherever they appear in the resolved command. The tool server
 * runs a fixed catalog with argv only, so a verb in the arguments can't run by itself - but an argument
 * that is one is never a legitimate scan input, and refusing it costs nothing. `setsid` is kept from
 * when tools ran locally (its child escaped the process-group kill). `env` is deliberately NOT listed: an
 * env-wrapped escalation (`env PATH=... sudo ...`) still contains the verb itself. */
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

/** Refused upfront with an actionable reason, rather than sent to the scanning host. */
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
  const settle = (message: string) => {
    moveTo(EXECUTION_LIFECYCLE, record, "failed");
    record.finishedAt = Date.now();
    record.result = failedResult(message);
  };
  recoverInterrupted(EXECUTION_LIFECYCLE, record, () =>
    settle("The backend restarted while this was running - the outcome is unknown."),
  );
  if (record.status === "pending_confirmation" && STDIN_MARKER.test(record.resolvedCommand)) {
    settle("The backend restarted before this was confirmed, and its stdin content was lost.");
  }
  return record;
}

/** Keeps waiting write_file content under MAX_PENDING_STDIN_BYTES by failing the oldest waiting
 * requests that carry some - the same end as content lost to a restart (recoverInterruptedExecution):
 * a failed run pauses its task for a human, where confirming it would have written an empty file.
 * Map order is insertion order, so the first entries are the oldest. */
function evictPendingStdin(): void {
  let total = 0;
  for (const content of pendingStdin.values()) total += Buffer.byteLength(content, "utf8");
  for (const [id, content] of pendingStdin) {
    if (total <= MAX_PENDING_STDIN_BYTES || pendingStdin.size <= 1) break;
    total -= Buffer.byteLength(content, "utf8");
    pendingStdin.delete(id);
    const record = executions.get(id);
    if (record?.status !== "pending_confirmation") continue;
    moveTo(EXECUTION_LIFECYCLE, record, "failed");
    record.finishedAt = Date.now();
    record.result = failedResult(
      "Dropped while waiting for approval: more write_file content was waiting than 8Rack keeps in memory " +
        `(${MAX_PENDING_STDIN_BYTES / (1024 * 1024)} MB). Ask the agent to write it again.`,
    );
    void persistExecutions(record.missionId).catch((err) => console.error("[tools] persist failed:", err));
  }
}

/** Agent-controlled argv can carry ANSI escapes and newlines - harmless to the argv-based spawn, but
 * able to forge or hide lines in the server log. */
function loggable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f]/g, " ");
}

/**
 * Runs an approved execution: calls the tool server (services/mcpClient.ts), then settles the record -
 * findings ingestion, history and all. The server owns its own filesystem and binaries; 8Rack still
 * caps concurrent calls, registers an AbortController so a cancel reaches the in-flight call, and feeds
 * ingestExecution the raw output the parsers need. See "Knowledge base and MCP" in DEVELOPMENT.md.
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

  moveTo(EXECUTION_LIFECYCLE, record, "running");
  record.startedAt = Date.now();
  void persistExecutions(record.missionId).catch((err) => console.error("[tools] persist failed:", err));

  const controller = new AbortController();
  runningControllers.set(record.id, controller);
  // The confirm route answers on this - without it an approved call would hold the HTTP request open
  // until the server finished.
  onStarted?.(record);
  const started = Date.now();
  let result: ExecutionResult;
  try {
    if (lostContent) throw new Error("This write's content is no longer held in memory, so nothing was written.");
    liveOutput.set(record.id, "");
    const call = await callMcpTool(record.mcp.serverId, record.mcp.toolName, record.arguments, controller.signal, content, (text) =>
      recordLiveOutput(record, text),
    );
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
    liveOutput.delete(record.id);
  }

  // Parsed under the MCP tool's own name (e.g. "nmap"), not the "<server>.nmap" catalog id - see
  // findingsManager.ts#ingestExecution and parsers/index.ts.
  record.finishedAt = Date.now();
  record.result = result;
  moveTo(EXECUTION_LIFECYCLE, record, result.cancelled ? "cancelled" : result.success ? "completed" : "failed");

  console.log(
    `[tools] ${record.status}: ${loggable(record.resolvedCommand)} (exit ${result.exitCode}, ${result.executionTimeMs}ms)`,
  );

  try {
    await ingestExecution(record);
  } catch (err) {
    console.error(`[tools] findings ingestion failed for execution "${record.id}":`, err);
  }

  await persistExecutions(record.missionId);
  return record;
}

/** The tool server's workspace tools, by their name on the server: they only touch the scanning host's
 * workspace (the server confines their paths), so mission scope has nothing to say about them. Without
 * this, any mission with a scope allowlist (and the Director refuses to start without one) rejected
 * every read_file/write_file/grep with "no identifiable target", and a filename like
 * `notes.example.org.txt` read as an out-of-scope host. This is 8Rack's list, not anything a server
 * claims - a server could still name another tool "grep", but the server is one the operator configured.
 * Every other tool reaches targets over the network, so it always gets the full scope check. */
export const WORKSPACE_TOOL_NAMES: ReadonlySet<string> = toolNamesWhere((p) => p.kind === "workspace");
/** Tools whose arguments are mostly hosts to contact - checked strictly even when a human approves them,
 * because a bare "localhost:3001" or "@ns.evil.gg" on an approval card reads like a harmless argument. */
export const HOST_ARGUMENT_TOOL_NAMES: ReadonlySet<string> = toolNamesWhere((p) => p.hostArguments === true);
const STDIN_TOOL_NAMES = toolNamesWhere((p) => p.stdin === true);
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
  const tool = getMcpTool(toolId);
  const mcpName = tool?.toolName;
  if (mcpName !== undefined && WORKSPACE_TOOL_NAMES.has(mcpName)) return undefined;
  // No human reads these arguments before they run, or the tool's whole job is reaching a host: every
  // host-shaped argument must be in scope, not just the ones on a known TLD (scopeMatcher.ts).
  const hostArguments = tool?.requiresApproval === false || (mcpName !== undefined && HOST_ARGUMENT_TOOL_NAMES.has(mcpName));

  let mission;
  try {
    mission = await getMission(missionId);
  } catch (err) {
    console.warn(`[tools] could not load mission "${missionId}" for scope check:`, err);
  }
  if (!mission) {
    return "Mission scope could not be checked - the mission record could not be loaded.";
  }

  const verdict = checkScope(mission.scope, mission.outOfScope, args, { hostArguments });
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

/** A request for a bare tool name (`nmap`) that a tool server offers as `<server>.nmap`: the error
 * names that id, so a model that dropped the prefix can correct itself. */
function notOnToolServer(id: string): ExecToolNotFoundError {
  const likely = listMcpTools().find((t) => t.toolName === id)?.id;
  const err = new ExecToolNotFoundError(id);
  if (likely) err.message += ` - tools run on a tool server; did you mean "${likely}"?`;
  return err;
}

/**
 * Validates a tool request and parks it as `pending_confirmation`. Every tool runs on a tool server
 * (`<server>.<tool>`, services/mcpClient.ts). Path containment and the executable are the scanning
 * host's job; 8Rack checks the arguments' shape, privilege verbs and mission scope. The approval gate
 * is 8Rack's - the server can't tell an approved call from an unapproved one - and a tool whose
 * approval switch is off is confirmed by the Orchestrator instead of a human
 * (orchestrator.ts#runWithoutAsking).
 */
export async function requestExecution(body: ToolRequestBody): Promise<ExecutionRecord> {
  const mcpTool: McpTool | undefined = getMcpTool(body.tool);
  if (!mcpTool) {
    const offline = offlineServerFor(body.tool);
    if (offline) throw new McpServerOfflineError(offline.id, body.tool, offline.error ?? `state: ${offline.state}`);
    throw notOnToolServer(body.tool);
  }
  if (!mcpTool.enabled) throw new ExecToolDisabledError(mcpTool.id);
  if (!Array.isArray(body.arguments) || body.arguments.some((a) => typeof a !== "string")) {
    throw new InvalidToolArgumentsError("arguments must be an array of strings");
  }

  // Only write_file takes content; anything else sent with stdin has it dropped, as the server would.
  // The content itself never lands in the (listable, persisted) record - only its byte count, so a
  // confirming human can still sanity-check it.
  const stdin = STDIN_TOOL_NAMES.has(mcpTool.toolName) ? body.stdin : undefined;
  // Missing content would replace the file with nothing - refuse it so the model can try again.
  if (STDIN_TOOL_NAMES.has(mcpTool.toolName) && stdin === undefined) {
    throw new InvalidToolArgumentsError(`${mcpTool.id} needs its content: arguments is ["<path>", "<content>"]`);
  }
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
    ...(mcpTool.sourceAddress ? { sourceAddress: mcpTool.sourceAddress } : {}),
    mcp: { serverId: mcpTool.serverId, toolName: mcpTool.toolName },
  };
  executions.set(record.id, record);
  if (stdin !== undefined) {
    pendingStdin.set(record.id, stdin);
    evictPendingStdin();
  }
  trimHistory(record.missionId);
  await persistExecutions(record.missionId);

  console.log(`[tools] requested: ${loggable(record.resolvedCommand)} (execution ${record.id})`);
  return record;
}

/** How much of a running tool's output is kept for a client that opens the page mid-run - the end of
 * it, which is where a scan's progress is. The full output arrives with the result. */
export const MAX_LIVE_OUTPUT_CHARS = 64 * 1024;

/** Output a running tool has sent so far, by execution id. Only while it runs: the result replaces it. */
const liveOutput = new Map<string, string>();

/** What a running tool has printed so far (the last MAX_LIVE_OUTPUT_CHARS), or undefined when it isn't running. */
export function getLiveOutput(executionId: string): string | undefined {
  return liveOutput.get(executionId);
}

function recordLiveOutput(record: ExecutionRecord, text: string): void {
  if (!liveOutput.has(record.id)) return; // the run has already settled
  const sofar = (liveOutput.get(record.id) ?? "") + text;
  liveOutput.set(record.id, sofar.length > MAX_LIVE_OUTPUT_CHARS ? sofar.slice(-MAX_LIVE_OUTPUT_CHARS) : sofar);
  publishMission(record.missionId, { type: "tool_output", executionId: record.id, content: text });
}

/** Execution ids with a confirm currently past its status check - see confirmExecution. */
const confirmingExecutions = new Set<string>();

/** `onStarted` fires once the call is under way, past every check that can refuse the confirm - so a
 * caller can answer the HTTP request then and let the run finish in the background.
 * `refuseScopeWarning` is for a confirm no human looked at (orchestrator.ts#runWithoutAsking): a scope
 * check that only produced a warning (mission not loadable, no target under no allowlist) is something
 * a human should see, so the confirm is refused and the record stays pending for one. */
export async function confirmExecution(
  id: string,
  onStarted?: (record: ExecutionRecord) => void,
  options: { refuseScopeWarning?: boolean } = {},
): Promise<ExecutionRecord> {
  const record = executions.get(id);
  if (!record) throw new ExecutionNotFoundError(id);
  if (record.status !== "pending_confirmation" || confirmingExecutions.has(id)) {
    throw new InvalidToolArgumentsError(`Execution "${id}" is not pending confirmation (status: ${record.status})`);
  }

  // The record stays pending_confirmation across the scope re-check's await below, so without this
  // a double-clicked Approve could run the command twice.
  confirmingExecutions.add(id);
  try {
    // Re-check mission scope at confirm time too - the mission's scope could have been edited (or the
    // mission deleted) since the request, and this is the last point before the command runs. A
    // now-out-of-scope target throws and leaves the execution parked for the human to reject.
    record.scopeWarning = await checkExecutionScope(record.missionId, record.toolId, record.arguments);
    // A reject or a mission delete that landed during that await wins - nothing has run yet.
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

export function rejectExecution(id: string): ExecutionRecord {
  const record = executions.get(id);
  if (!record) throw new ExecutionNotFoundError(id);
  if (record.status !== "pending_confirmation") {
    throw new InvalidToolArgumentsError(`Execution "${id}" is not pending confirmation (status: ${record.status})`);
  }
  pendingStdin.delete(id);
  moveTo(EXECUTION_LIFECYCLE, record, "rejected");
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

/** Aborts every in-flight tool call - called on backend shutdown, so the tool server's runs are
 * cancelled (it kills the process group when the call is dropped) rather than left going. */
export function abortAllExecutions(): void {
  for (const controller of runningControllers.values()) controller.abort();
}

export function getExecution(id: string): ExecutionRecord | undefined {
  return executions.get(id);
}

export function listExecutions(missionId: string): ExecutionRecord[] {
  return missionExecutions(missionId);
}
