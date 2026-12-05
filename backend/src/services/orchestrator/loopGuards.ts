/**
 * The loop guards: what stops a small model from asking again for what it already has or was refused
 * (see DEVELOPMENT.md, "The orchestrator"). Each takes the task or mission it checks; none keeps state.
 */
import type { ExecutionRecord } from "../../types/execution.js";
import type { ChatMessage } from "../../types/ollama.js";
import { getMcpTool } from "../mcpClient.js";
import { getExecution, listExecutions } from "../toolManager.js";
import { toolNamesWhere } from "../toolProfiles.js";
import { CREATE_FINDING_TOOL, RECORDING_TOOLS, VALIDATE_FINDING_TOOL, VALIDATOR_AGENT_ID } from "./toolNames.js";
import { parseToolRequest, parseToolRequests, writtenRecordIn } from "./toolRequestParser.js";
import { truncateForTranscript } from "./transcript.js";
import type { OrchestratorTask, ToolRequest } from "./types.js";

/** How many times one task's reply is sent back for writing a finding or verdict as text. One is
 * usually enough for a small model to resend it as a tool call; past that it's not going to. */
export const MAX_RECORDING_CORRECTIONS = 2;

export function recordingCorrection(task: OrchestratorTask, reply: string): string | undefined {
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

/**
 * Local models often answer a successful create_finding/upsert_asset/validate_finding by sending the
 * identical call again, instead of a closing message - left alone that runs to the tool-call cap and
 * fails a work order whose work is already done, re-recording the same thing each time. Re-running
 * these can't produce anything new, so a reply made only of calls already recorded since the last
 * real tool means the agent is finished. Returns the last such call's result to close on, or undefined
 * when this isn't such a repeat. Real tools aren't covered: running one twice can be deliberate, and it
 * stays behind its own confirmation.
 */
export function repeatOfRecordedCalls(messages: OrchestratorTask["messages"], requests: ToolRequest[]): string | undefined {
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
export const MAX_FAILED_RECORDING_REPEATS = 2;

/**
 * The failure to close on when a model is stuck resending a recording call the tool has already refused
 * with the same arguments - it won't get a different answer, and left alone that burns the rest of the
 * tool-call cap and fails an order whose real work is already done. Undefined when it isn't stuck.
 */
export function stuckRecordingFailure(messages: OrchestratorTask["messages"], request: ToolRequest): string | undefined {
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

export const REPEATED_REJECTION_MARK = "repeatOfRejected";

export function wasRejectedBefore(task: OrchestratorTask, toolId: string, args: string[]): boolean {
  const key = JSON.stringify(args);
  return task.toolExecutionIds.some((id) => {
    const execution = getExecution(id);
    return execution?.status === "rejected" && execution.toolId === toolId && JSON.stringify(execution.arguments) === key;
  });
}

/** Read-only scanners whose recorded output can stand in for running the identical command again, by
 * their name on the tool server (`tools.nmap` is the server's `nmap`): `reusableRuns` in toolProfiles.ts. */
export const REUSABLE_RUN_TOOL_NAMES = toolNamesWhere((p) => p.reusableRuns === true);

/** Older than this, a run is stale enough that asking again is reasonable - it goes to a human. */
export const REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Validators kept asking for the exact scan recon had just run (in one live run, 4 of 5 re-requested
 * the same `nmap -sV --top-ports 1000`), putting an approval card in front of the human for output
 * that already exists. The newest successful run of the identical command (same tool, same
 * arguments) in this mission, within REUSE_MAX_AGE_MS, is returned instead - nothing runs, so
 * nothing needs approving. Any change to the arguments, such as a narrower port, is a new request.
 *
 * Matched on the `<server>.<tool>` id, so two servers' runs never stand in for each other: they scan
 * from different hosts. A run from before every tool ran on a tool server (no `mcp`) never matches a
 * tool-server id either.
 */
export function findReusableRun(missionId: string, toolId: string, args: string[], now = Date.now()): ExecutionRecord | undefined {
  const key = JSON.stringify(args);
  let newest: ExecutionRecord | undefined;
  for (const e of listExecutions(missionId)) {
    if (e.status !== "completed" || !e.result?.success || e.toolId !== toolId) continue;
    if (!e.mcp || !REUSABLE_RUN_TOOL_NAMES.has(e.mcp.toolName)) continue;
    if (JSON.stringify(e.arguments) !== key) continue;
    const finished = e.finishedAt ?? e.createdAt;
    if (now - finished > REUSE_MAX_AGE_MS) continue;
    if (!newest || finished > (newest.finishedAt ?? newest.createdAt)) newest = e;
  }
  return newest;
}

export function reusedRunMessage(execution: ExecutionRecord, alreadyGiven: boolean): string {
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
export const SAME_TASK_FETCH_TOOL_NAMES = toolNamesWhere((p) => p.sameTaskFetch === true);

export const SAME_TASK_REPEAT_MARK = "repeatOfFetch";

/** curl arguments that send data or change the method. A repeat of such a request can be meant (a
 * second POST is a second action), so it always goes to a human. */
export function sendsDataOrChangesMethod(args: string[]): boolean {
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
  // Matched by the name on the server: toolId is `<server>.<tool>`.
  const name = getMcpTool(toolId)?.toolName ?? toolId;
  if (!SAME_TASK_FETCH_TOOL_NAMES.has(name) || sendsDataOrChangesMethod(args)) return undefined;
  const key = JSON.stringify(args);
  for (let i = task.toolExecutionIds.length - 1; i >= 0; i--) {
    const e = getExecution(task.toolExecutionIds[i]);
    if (e?.status === "completed" && e.result?.success && e.toolId === toolId && JSON.stringify(e.arguments) === key) return e;
  }
  return undefined;
}

/** The output once more on the first repeat - the context budget may have shortened the original
 * (contextBudget.ts) - and a bare reminder after that. */
export function sameTaskFetchMessage(execution: ExecutionRecord, alreadyRepeated: boolean): string {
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
