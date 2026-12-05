/**
 * The Orchestrator: one agent's tool-calling loop for a task - its lifecycle (create, advance, resume,
 * guide, cancel), persistence and the dispatch of each tool request. The parts it calls are in
 * orchestrator/: the reply parser, the tools preamble, the loop guards and the pseudo-tools.
 */
import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import type { AgentWithStatus } from "../types/agent.js";
import type { ExecutionRecord } from "../types/execution.js";
import type { ChatMessage } from "../types/ollama.js";
import { logActivity } from "./activityLog.js";
import { getAgent } from "./agentManager.js";
import { streamAgentChat } from "./chatService.js";
import { AgentNotFoundError, InvalidTaskStateError, RequestCancelledError, TaskNotFoundError } from "./errors.js";
import { getMcpTool } from "./mcpClient.js";
import { onMissionDeleted } from "./missionManager.js";
import { listMissionIds, readMissionJson, writeMissionJson } from "./missionStore.js";
import {
  REPEATED_REJECTION_MARK,
  SAME_TASK_REPEAT_MARK,
  findReusableRun,
  findSameTaskFetch,
  recordingCorrection,
  repeatOfRecordedCalls,
  reusedRunMessage,
  sameTaskFetchMessage,
  stuckRecordingFailure,
  wasRejectedBefore,
} from "./orchestrator/loopGuards.js";
import { runUpsertAsset } from "./orchestrator/pseudoTools/assets.js";
import { runLookupCves } from "./orchestrator/pseudoTools/cves.js";
import { runCreateFinding, runFindingsQuery } from "./orchestrator/pseudoTools/findings.js";
import { runKnowledgeBaseSearch } from "./orchestrator/pseudoTools/knowledgeBase.js";
import { runValidateFinding } from "./orchestrator/pseudoTools/validateFinding.js";
import {
  CREATE_FINDING_TOOL,
  LOOKUP_CVES_TOOL,
  QUERY_FINDINGS_TOOL,
  RECORDING_TOOLS,
  SEARCH_KNOWLEDGE_BASE_TOOL,
  UPSERT_ASSET_TOOL,
  VALIDATE_FINDING_TOOL,
  WRITE_FILE_TOOL_ID,
} from "./orchestrator/toolNames.js";
import { claimsToolResult, parseToolRequests } from "./orchestrator/toolRequestParser.js";
import { buildToolsPreamble } from "./orchestrator/toolsPreamble.js";
import { truncateForTranscript, truncateParsedOutputForTranscript } from "./orchestrator/transcript.js";
import type { ChunkListener, OrchestratorTask, ToolRequest } from "./orchestrator/types.js";
import { cancelExecution, confirmExecution, getExecution, rejectExecution, requestExecution } from "./toolManager.js";
import { TASK_LIFECYCLE, moveTo, recoverInterrupted } from "./statusLifecycle.js";
export { recordingCorrectionNote, findReusableRun, findSameTaskFetch } from "./orchestrator/loopGuards.js";
export { ungroundedFindingRefusal } from "./orchestrator/pseudoTools/findings.js";
export {
  resolveDuplicateOf,
  duplicateRefusal,
  duplicateSeverityRefusal,
  validateFindingArgsError,
} from "./orchestrator/pseudoTools/validateFinding.js";
export { EXAMPLE_PLACEHOLDERS, VALIDATOR_AGENT_ID } from "./orchestrator/toolNames.js";
export {
  parseToolRequests,
  parseToolRequest,
  claimsToolResult,
  writtenRecordIn,
} from "./orchestrator/toolRequestParser.js";
export { buildToolsPreamble } from "./orchestrator/toolsPreamble.js";
export type { PreambleContext } from "./orchestrator/toolsPreamble.js";
export type { ChunkListener, TaskStatus, ToolRequest, OrchestratorTask } from "./orchestrator/types.js";

function splitWriteFileContent(toolRequest: {
  tool: string;
  arguments: string[];
}): { arguments: string[]; stdin: string | undefined } {
  // The local tool, or a tool server's write_file (`<server>.write_file`), which takes the same shape.
  const isWriteFile = toolRequest.tool === WRITE_FILE_TOOL_ID || getMcpTool(toolRequest.tool)?.toolName === WRITE_FILE_TOOL_ID;
  if (!isWriteFile) return { arguments: toolRequest.arguments, stdin: undefined };
  const [path, content] = toolRequest.arguments;
  return { arguments: path !== undefined ? [path] : [], stdin: content };
}

const tasks = new Map<string, OrchestratorTask>();
const TASKS_FILE = "orchestrator-tasks.json";

/** Same pattern as toolManager.ts's runningControllers - lets cancelTask abort a same-task
 * advance() loop that's actually in flight right now, independent of the signal the *creating*
 * request happened to pass in (which only ever reaches that one call - a cancel arriving from a
 * different connection, or cancelPlan, previously had no way to reach a running generation at
 * all). See advanceTask below and the "cancelTask doesn't abort in-flight generation" audit finding. */
const runningTaskControllers = new Map<string, AbortController>();
/** When the current advanceTask run started, per task - see OrchestratorTask.activeMs. */
const runStartedAt = new Map<string, number>();

function activeTimeMs(task: OrchestratorTask): number {
  const started = runStartedAt.get(task.id);
  return (task.activeMs ?? 0) + (started === undefined ? 0 : Date.now() - started);
}

function missionTasks(missionId: string): OrchestratorTask[] {
  return [...tasks.values()].filter((t) => t.missionId === missionId).sort((a, b) => b.createdAt - a.createdAt);
}

// See missionManager.ts#onMissionDeleted - a deleted mission's tasks must stop returning from
// listTasks/getTask, and a still-running one must actually be aborted so it can't resurrect the
// just-deleted directory via a later persistTasks() call.
onMissionDeleted((missionId) => {
  clearTimeout(persistTimers.get(missionId));
  persistTimers.delete(missionId);
  for (const [id, task] of tasks) {
    if (task.missionId !== missionId) continue;
    runningTaskControllers.get(id)?.abort();
    runningTaskControllers.delete(id);
    tasks.delete(id);
  }
});

async function persistTasks(missionId: string): Promise<void> {
  await writeMissionJson(missionId, TASKS_FILE, missionTasks(missionId));
}

/** Before this, a task was written only when a whole advanceTask run ended, so a crash mid-run lost
 * every step of it. Now each step (and every status change, via touch) schedules a write; writes
 * within PERSIST_DEBOUNCE_MS of each other coalesce into one, since a run of pseudo-tool calls can
 * change the task many times a second. */
const PERSIST_DEBOUNCE_MS = 250;
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function schedulePersist(missionId: string): void {
  if (persistTimers.has(missionId)) return;
  const timer = setTimeout(() => {
    persistTimers.delete(missionId);
    void persistTasks(missionId).catch((err) => console.error("[orchestrator] persist failed:", err));
  }, PERSIST_DEBOUNCE_MS);
  timer.unref?.();
  persistTimers.set(missionId, timer);
}

/** Hydrates in-memory tasks from disk - called once at server startup so task history survives a
 * restart instead of only being written-through from that point on. */
export async function loadTasksFromDisk(): Promise<void> {
  const missionIds = await listMissionIds();
  for (const missionId of missionIds) {
    const missionTasksOnDisk = await readMissionJson<OrchestratorTask>(missionId, TASKS_FILE);
    for (const task of missionTasksOnDisk) {
      // Whatever was driving a "running" task died with the old process, and nothing else would
      // ever settle it. A task paused on a human stays resumable as-is.
      recoverInterrupted(TASK_LIFECYCLE, task, () => {
        task.status = "failed";
        task.error = "The backend restarted while this task was running.";
      });
      tasks.set(task.id, task);
    }
  }
}

/**
 * Describes the available tools and the exact JSON shape the agent must respond with to request
 * one — distinct from Ollama's native tool_calls convention (used by the streamChatWithTools
 * path): this is a plain-text convention the Orchestrator itself parses out of the agent's reply,
 * matching the task spec's standardized Tool Request format exactly.
 *
 * When `agent.execTools` is set, only those exec tools are listed — an undirected agent (the
 * field omitted) still sees every enabled tool, matching the pre-allowlist behavior.
 */

async function collectAgentReply(
  agentId: string,
  agent: AgentWithStatus | undefined,
  missionId: string,
  messages: ChatMessage[],
  model?: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<string> {
  let content = "";
  const toolsPreamble = await buildToolsPreamble(agentId, agent, missionId);
  for await (const chunk of streamAgentChat({ agentId, messages, model, toolsPreamble }, signal)) {
    const piece = chunk.message?.content ?? "";
    if (piece) onChunk?.(piece);
    content += piece;
  }
  return content;
}

function touch(task: OrchestratorTask): void {
  task.updatedAt = Date.now();
  schedulePersist(task.missionId);
}

/** Advances a task by exactly one step: one agent call, then either a tool request or a final answer. */
/**
 * Entry point for every top-level advance() call (createTask/resumeTask/provideGuidance/
 * continueTask - not the internal pseudo-tool recursion inside advance() itself, which already
 * has the combined signal from its own outer call). Registers a per-task AbortController that
 * cancelTask can abort independently of callerSignal (the creating request's own disconnect
 * signal), combining the two via AbortSignal.any so either one stops the loop.
 */
async function advanceTask(task: OrchestratorTask, onChunk?: ChunkListener, callerSignal?: AbortSignal): Promise<OrchestratorTask> {
  const controller = new AbortController();
  runningTaskControllers.set(task.id, controller);
  const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
  runStartedAt.set(task.id, Date.now());
  try {
    return await advance(task, onChunk, signal);
  } catch (err) {
    if (err instanceof RequestCancelledError) throw err;
    // Anything advance() didn't anticipate must still settle the task - left at "running" it would
    // read as in progress forever, with nothing driving it.
    if (moveTo(TASK_LIFECYCLE, task, "failed")) task.error = err instanceof Error ? err.message : "Task step failed";
    touch(task);
    return task;
  } finally {
    task.activeMs = activeTimeMs(task);
    runStartedAt.delete(task.id);
    runningTaskControllers.delete(task.id);
  }
}

function stopForTime(task: OrchestratorTask): OrchestratorTask {
  moveTo(TASK_LIFECYCLE, task, "max_time_reached");
  task.error = `Stopped after ${Math.round(env.maxOrchestratorTaskTimeMs / 60_000)} minutes of agent time (MAX_ORCHESTRATOR_TASK_TIME_MS).`;
  touch(task);
  return task;
}

/** Every tool-call attempt counts against a cap, valid or not, so a model that keeps requesting
 * malformed/unknown tools can't loop forever without ever incrementing toward the limit. Record-only
 * calls (RECORDING_TOOLS) have their own, higher cap: a recon order on a small target spent 10 of its
 * 20 calls on upsert_asset and stopped after a handful of scans. Everything else - real runs,
 * lookups, malformed calls - shares MAX_ORCHESTRATOR_TOOL_CALLS. */
function spendToolCall(task: OrchestratorTask, tool?: string): boolean {
  const records = task.recordCallCount ?? 0;
  const isRecord = tool !== undefined && RECORDING_TOOLS.has(tool);
  const [used, cap, name, what] = isRecord
    ? [records, env.maxOrchestratorRecordCalls, "MAX_ORCHESTRATOR_RECORD_CALLS", "record calls"]
    : [task.toolCallCount - records, env.maxOrchestratorToolCalls, "MAX_ORCHESTRATOR_TOOL_CALLS", "tool calls"];
  if (used >= cap) {
    moveTo(TASK_LIFECYCLE, task, "max_executions_reached");
    task.error = `Stopped after ${cap} ${what} (${name}).`;
    touch(task);
    return false;
  }
  task.toolCallCount++;
  if (isRecord) task.recordCallCount = records + 1;
  return true;
}

async function advance(task: OrchestratorTask, onChunk?: ChunkListener, signal?: AbortSignal): Promise<OrchestratorTask> {
  // Each step starts with the previous one's messages on disk - a pseudo-tool result appended just
  // before this recursion would otherwise wait out the next (possibly minutes-long) generation.
  schedulePersist(task.missionId);
  if (activeTimeMs(task) > env.maxOrchestratorTaskTimeMs) return stopForTime(task);

  const agent = await getAgent(task.agentId);

  let toolRequest: ToolRequest;
  if (task.queuedToolCalls?.length) {
    if (signal?.aborted) {
      moveTo(TASK_LIFECYCLE, task, "cancelled");
      touch(task);
      return task;
    }
    // Written out as its own assistant turn so each result in the transcript directly follows the
    // call it answers, the same shape a one-call-per-reply model produces.
    toolRequest = task.queuedToolCalls.shift()!;
    task.messages.push({ role: "assistant", content: JSON.stringify(toolRequest) });
  } else {
    let reply: string;
    // The cap used to be checked only between generations, so one runaway generation could run as
    // long as it liked. The rest of the budget now bounds this call too.
    const timeLeft = AbortSignal.timeout(Math.max(1, env.maxOrchestratorTaskTimeMs - activeTimeMs(task)));
    try {
      reply = await collectAgentReply(
        task.agentId,
        agent,
        task.missionId,
        task.messages,
        task.model,
        onChunk,
        signal ? AbortSignal.any([signal, timeLeft]) : timeLeft,
      );
    } catch (err) {
      if (timeLeft.aborted && !signal?.aborted) return stopForTime(task);
      if (err instanceof RequestCancelledError) {
        moveTo(TASK_LIFECYCLE, task, "cancelled");
        touch(task);
        throw err;
      }
      if (moveTo(TASK_LIFECYCLE, task, "failed")) task.error = err instanceof Error ? err.message : "Agent call failed";
      touch(task);
      return task;
    }

    // A cancel that landed right as the stream finished: nothing threw, but the task is already
    // terminal and must not be overwritten as "completed" below.
    if (signal?.aborted) {
      moveTo(TASK_LIFECYCLE, task, "cancelled");
      touch(task);
      return task;
    }

    if (!reply.trim()) {
      if (moveTo(TASK_LIFECYCLE, task, "failed")) task.error = "The model returned an empty response.";
      touch(task);
      return task;
    }

    task.messages.push({ role: "assistant", content: reply });

    const requests = parseToolRequests(reply);
    if (requests.length === 0) {
      if (claimsToolResult(reply)) {
        if (!spendToolCall(task)) return task;
        task.messages.push({
          role: "tool",
          content: JSON.stringify({
            error: "That was a tool result you wrote yourself - nothing ran. Request a tool to run it, or answer in plain text if you're finished.",
          }),
        });
        return advance(task, onChunk, signal);
      }
      const correction = recordingCorrection(task, reply);
      if (correction !== undefined) {
        // Not a tool call: MAX_RECORDING_CORRECTIONS bounds it, and spending one would clear the work
        // order's "no tool used" mark for a task that still ends up recording nothing.
        task.recordingCorrections = (task.recordingCorrections ?? 0) + 1;
        task.messages.push({ role: "tool", content: JSON.stringify({ error: correction }) });
        return advance(task, onChunk, signal);
      }
      moveTo(TASK_LIFECYCLE, task, "completed");
      task.finalResponse = reply;
      touch(task);
      return task;
    }

    const recorded = repeatOfRecordedCalls(task.messages, requests);
    if (recorded !== undefined) {
      moveTo(TASK_LIFECYCLE, task, "completed");
      task.finalResponse = recorded;
      touch(task);
      return task;
    }

    toolRequest = requests[0];
    task.queuedToolCalls = requests.slice(1);
  }

  const stuckOn = stuckRecordingFailure(task.messages, toolRequest);
  if (stuckOn !== undefined) {
    moveTo(TASK_LIFECYCLE, task, "completed");
    task.finalResponse = `Stopped after repeated failed ${toolRequest.tool} calls: ${stuckOn} Anything recorded before this still stands.`;
    touch(task);
    return task;
  }

  if (!spendToolCall(task, toolRequest.tool)) return task;

  if (toolRequest.tool === SEARCH_KNOWLEDGE_BASE_TOOL) {
    task.messages.push({ role: "tool", content: await runKnowledgeBaseSearch(toolRequest.arguments) });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === QUERY_FINDINGS_TOOL) {
    task.messages.push({ role: "tool", content: runFindingsQuery(task.missionId, toolRequest.arguments) });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === LOOKUP_CVES_TOOL) {
    task.messages.push({ role: "tool", content: await runLookupCves(task.missionId, toolRequest.arguments) });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === CREATE_FINDING_TOOL) {
    task.messages.push({
      role: "tool",
      content: await runCreateFinding(task.missionId, task.agentId, toolRequest.arguments),
    });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === UPSERT_ASSET_TOOL) {
    task.messages.push({
      role: "tool",
      content: await runUpsertAsset(task.missionId, task.agentId, toolRequest.arguments),
    });
    return advance(task, onChunk, signal);
  }

  if (toolRequest.tool === VALIDATE_FINDING_TOOL) {
    task.messages.push({
      role: "tool",
      content: await runValidateFinding(task, toolRequest.arguments),
    });
    return advance(task, onChunk, signal);
  }

  // Enforced here too, not just by omitting the tool from the preamble - a model can still guess
  // or recall a tool id it isn't supposed to have, and the preamble alone is only a suggestion.
  if (agent?.execTools && !agent.execTools.includes(toolRequest.tool)) {
    task.messages.push({
      role: "tool",
      content: JSON.stringify({
        error: `Agent "${task.agentId}" is not permitted to use tool "${toolRequest.tool}"`,
      }),
    });
    moveTo(TASK_LIFECYCLE, task, "waiting_guidance");
    touch(task);
    return task;
  }

  // Checked here, right before creating a real execution, rather than trusting the caller-facing
  // functions alone: a cancel that raced this exact tool-call decision (arrived after the reply
  // above but before this point) must not spawn a new pending execution for a task that's already
  // terminal. See the "cancelTask doesn't abort in-flight generation" audit finding.
  if (signal?.aborted) {
    moveTo(TASK_LIFECYCLE, task, "cancelled");
    touch(task);
    return task;
  }

  const { arguments: execArguments, stdin } = splitWriteFileContent(toolRequest);

  // Local models often answer a rejection by asking for the very same command again, putting the
  // same approval card back in front of the human each time. An exact repeat of a rejected request
  // is refused here instead; a second refused repeat pauses the task for a note.
  if (wasRejectedBefore(task, toolRequest.tool, execArguments)) {
    const repeats = task.messages.filter((m) => m.role === "tool" && m.content.includes(REPEATED_REJECTION_MARK)).length;
    task.messages.push({
      role: "tool",
      content: JSON.stringify({
        rejected: true,
        [REPEATED_REJECTION_MARK]: true,
        message: "The user already rejected this exact request (same tool and arguments). Don't ask for it again - try a different approach or finish with what you have.",
      }),
    });
    if (repeats >= 1) {
      moveTo(TASK_LIFECYCLE, task, "waiting_guidance");
      touch(task);
      return task;
    }
    return advance(task, onChunk, signal);
  }

  const fetched = stdin === undefined ? findSameTaskFetch(task, toolRequest.tool, execArguments) : undefined;
  if (fetched) {
    const alreadyRepeated = task.messages.some(
      (m) => m.role === "tool" && m.content.includes(`"${SAME_TASK_REPEAT_MARK}":true`) && m.content.includes(fetched.id),
    );
    task.messages.push({ role: "tool", content: sameTaskFetchMessage(fetched, alreadyRepeated) });
    touch(task);
    return advance(task, onChunk, signal);
  }

  const earlier = stdin === undefined ? findReusableRun(task.missionId, toolRequest.tool, execArguments) : undefined;
  if (earlier) {
    const alreadyGiven = task.reusedExecutionIds?.includes(earlier.id) ?? false;
    if (!alreadyGiven) task.reusedExecutionIds = [...(task.reusedExecutionIds ?? []), earlier.id];
    task.messages.push({ role: "tool", content: reusedRunMessage(earlier, alreadyGiven) });
    touch(task);
    return advance(task, onChunk, signal);
  }

  let record: ExecutionRecord;
  try {
    record = await requestExecution({
      tool: toolRequest.tool,
      arguments: execArguments,
      missionId: task.missionId,
      agentId: task.agentId,
      stdin,
    });
  } catch (err) {
    // Previously this fed the error straight back and recursed immediately - the agent would
    // silently retry (or give up) with zero human visibility into *why*, e.g. "that tool isn't
    // installed" or "that argument isn't allowed". Pausing here (same as a failed execution below)
    // gives the human a chance to steer it - "try httpx instead" - before another guess gets spent
    // against the tool-call cap.
    task.messages.push({
      role: "tool",
      content: JSON.stringify({ error: err instanceof Error ? err.message : "Tool request was invalid" }),
    });
    moveTo(TASK_LIFECYCLE, task, "waiting_guidance");
    touch(task);
    return task;
  }

  // Re-checked here too, not just before the call above: a cancel could have arrived while
  // requestExecution() itself was awaiting (getMission()/persistExecutions() in toolManager.ts) - a
  // narrower version of the same race the pre-call check closes. Without this, the code below would
  // overwrite the "cancelled" status cancelTask() just set, resurrecting the task into
  // waiting_confirmation with a pending execution the user never approved. Nothing has run yet, so
  // reject it - the same terminal state cancelTask itself would have put it in had
  // pendingExecutionId already been set at the time of the cancel.
  if (signal?.aborted) {
    try {
      rejectExecution(record.id);
    } catch {
      // Already handled elsewhere between the check above and here - nothing left to do.
    }
    moveTo(TASK_LIFECYCLE, task, "cancelled");
    touch(task);
    return task;
  }

  task.toolExecutionIds.push(record.id);
  task.pendingExecutionId = record.id;
  moveTo(TASK_LIFECYCLE, task, "waiting_confirmation");
  touch(task);

  if (getMcpTool(record.toolId)?.requiresApproval === false) return runWithoutAsking(task, record, onChunk, signal);
  return task;
}

/**
 * A tool a human set to run without approval (Tools → MCP servers): confirm it here instead of
 * waiting, then carry on with its result as if it had been approved. The record was still created by
 * requestExecution, so scope, argument and privilege checks ran, and confirmExecution checks scope
 * again. If the run can't start (the concurrency cap, a scope change), the task stays waiting and the
 * record pending, so it reaches a human like any other request.
 */
async function runWithoutAsking(
  task: OrchestratorTask,
  record: ExecutionRecord,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<OrchestratorTask> {
  // A scope check that only warned (the mission couldn't be loaded, or no target and no allowlist) is
  // for a human to read before anything runs.
  if (record.scopeWarning) return task;
  let execution: ExecutionRecord;
  try {
    execution = await confirmExecution(record.id, undefined, { refuseScopeWarning: true });
  } catch (err) {
    console.warn(`[orchestrator] ${record.toolId} runs without asking, but couldn't start - left for a human:`, err);
    return task;
  }
  await logActivity(task.missionId, "tool_auto_approved", `Ran ${record.toolId} without asking: ${record.resolvedCommand}`, {
    executionId: record.id,
    tool: record.toolId,
  }).catch((err) => console.error("[orchestrator] activity log failed:", err));
  // A cancel that landed while the tool ran has already settled the task.
  if (task.status !== "waiting_confirmation" || task.pendingExecutionId !== record.id) return task;
  if (!applyExecutionResult(task, getExecution(record.id) ?? execution)) return task;
  // Continue inside the same step (this is already under advanceTask), so the time spent counts
  // toward the task's time cap and the tool-call cap check in advance() still applies.
  task.pendingExecutionId = undefined;
  moveTo(TASK_LIFECYCLE, task, "running");
  touch(task);
  return advance(task, onChunk, signal);
}

export async function createTask(
  agentId: string,
  objective: string,
  missionId: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
  model?: string,
  /** Called with the task as soon as it exists, before the first generation - this function only
   * resolves once that generation settles, too late for a caller that needs to be able to cancel it. */
  onCreated?: (task: OrchestratorTask) => void,
): Promise<OrchestratorTask> {
  const agent = await getAgent(agentId);
  if (!agent) throw new AgentNotFoundError(agentId);

  const task: OrchestratorTask = {
    id: randomUUID(),
    missionId,
    agentId,
    model,
    objective,
    messages: [{ role: "user", content: objective }],
    status: "running",
    toolExecutionIds: [],
    toolCallCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  tasks.set(task.id, task);
  onCreated?.(task);
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

/**
 * Call once the pending execution (task.pendingExecutionId) has been confirmed or rejected via
 * the existing POST /api/tools/executions/:id/confirm|reject endpoints. Feeds the outcome back to
 * the agent as a tool-role message and continues the loop.
 */
/**
 * Feeds a settled execution's result into the task's transcript. Returns false when the task should
 * stop here for guidance (a failed or forcibly-cancelled run), true when it should carry on; the
 * caller then clears the pending execution and advances.
 */
function applyExecutionResult(task: OrchestratorTask, execution: ExecutionRecord): boolean {
  const resultMessage: ChatMessage =
    execution.status === "rejected"
      ? { role: "tool", content: JSON.stringify({ rejected: true, message: "The user rejected this tool execution." }) }
      : {
          role: "tool",
          content: JSON.stringify({
            tool: execution.toolId,
            status: execution.status,
            success: execution.result?.success ?? false,
            exitCode: execution.result?.exitCode ?? null,
            stdout: truncateForTranscript(execution.result?.stdout ?? ""),
            stderr: truncateForTranscript(execution.result?.stderr ?? ""),
            timedOut: execution.result?.timedOut ?? false,
            cancelled: execution.result?.cancelled ?? false,
            parsedOutput: truncateParsedOutputForTranscript(execution.result?.parsedOutput),
          }),
        };

  task.messages.push(resultMessage);
  if (execution.status !== "completed") task.queuedToolCalls = undefined;

  // A failed or forcibly-cancelled execution pauses for human guidance instead of letting the
  // agent guess what to do next on its own - see provideGuidance below. A successful run or an
  // explicit reject (already a deliberate human decision, not a failure to react to) both continue
  // automatically exactly as before - no added friction on the common path.
  if (execution.status === "failed" || execution.status === "cancelled") {
    moveTo(TASK_LIFECYCLE, task, "waiting_guidance");
    touch(task);
    return false;
  }
  return true;
}

export async function resumeTask(id: string, onChunk?: ChunkListener, signal?: AbortSignal): Promise<OrchestratorTask> {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (task.status !== "waiting_confirmation" || !task.pendingExecutionId) {
    throw new InvalidTaskStateError(`Task "${id}" is not waiting on a tool confirmation (status: ${task.status})`);
  }

  const execution = getExecution(task.pendingExecutionId);
  if (!execution) throw new InvalidTaskStateError(`Pending execution "${task.pendingExecutionId}" is missing`);
  if (execution.status === "pending_confirmation" || execution.status === "running") {
    throw new InvalidTaskStateError(
      `Execution "${execution.id}" hasn't been confirmed or rejected yet (status: ${execution.status}) - ` +
        "call POST /api/tools/executions/:id/confirm or /reject first",
    );
  }

  if (!applyExecutionResult(task, execution)) {
    void persistTasks(task.missionId).catch((err) => console.error("[orchestrator] persist failed:", err));
    return task;
  }

  task.pendingExecutionId = undefined;
  moveTo(TASK_LIFECYCLE, task, "running");
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

/**
 * Resumes a task paused at "waiting_guidance" - either a tool request that failed outright (no
 * execution was ever created, see advance()'s requestExecution catch) or a confirmed execution
 * that came back failed/cancelled (see resumeTask above). An optional human note - e.g. "that tool
 * isn't installed, try httpx instead" or "the path doesn't exist, try /var/www" - is appended as a
 * fresh user message before the agent reasons about what to do next; omitting it just lets the
 * agent try again on its own with only what's already in the transcript.
 */
export async function provideGuidance(
  id: string,
  note?: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<OrchestratorTask> {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (task.status !== "waiting_guidance") {
    throw new InvalidTaskStateError(`Task "${id}" is not waiting on guidance (status: ${task.status})`);
  }

  if (note?.trim()) task.messages.push({ role: "user", content: note.trim() });
  task.queuedToolCalls = undefined;
  task.pendingExecutionId = undefined;
  moveTo(TASK_LIFECYCLE, task, "running");
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

/**
 * Sends a follow-up message into an already-completed task, continuing the same conversation
 * (full message history, same toolExecutionIds/toolCallCount) instead of starting a fresh task
 * with no memory of what came before. Only valid from "completed" - the other terminal statuses
 * (failed/cancelled/max_executions_reached/max_time_reached) each represent a state the caps or an
 * explicit cancel decided the loop shouldn't continue from, and "waiting_confirmation" already has
 * its own continuation path (resumeTask, above).
 */
export async function continueTask(
  id: string,
  message: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
): Promise<OrchestratorTask> {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (task.status !== "completed") {
    throw new InvalidTaskStateError(`Task "${id}" can only be continued from "completed" (status: ${task.status})`);
  }

  task.messages.push({ role: "user", content: message });
  moveTo(TASK_LIFECYCLE, task, "running");
  try {
    const result = await advanceTask(task, onChunk, signal);
    await persistTasks(task.missionId);
    return result;
  } catch (err) {
    await persistTasks(task.missionId).catch(() => {});
    throw err;
  }
}

export function cancelTask(id: string): OrchestratorTask {
  const task = tasks.get(id);
  if (!task) throw new TaskNotFoundError(id);
  if (!["running", "waiting_confirmation", "waiting_guidance"].includes(task.status)) {
    throw new InvalidTaskStateError(`Task "${id}" has already finished (status: ${task.status})`);
  }
  // Abort a same-task advance() loop that's actually running right now - e.g. this cancel arrived
  // from a different connection than the one that created/resumed the task, or in the window
  // between the agent's generation finishing and that request's own disconnect being observed.
  // Without this, cancelTask only ever flipped the in-memory status below; the still-running loop
  // had no way to find out and could keep going - pushing the assistant message, requesting a new
  // execution, and resurrecting a task the user already cancelled. See advanceTask above.
  runningTaskControllers.get(id)?.abort();
  if (task.pendingExecutionId) {
    // cancelExecution only works on an execution that's actually running (has a registered
    // AbortController) - one still sitting at pending_confirmation (the common case: the task was
    // cancelled before the user ever approved the tool) has no process to abort, so cancelExecution
    // would throw and, uncaught, leave the ExecutionRecord stuck at pending_confirmation forever
    // even though the task itself now shows cancelled. rejectExecution is the correct terminal
    // state for that case - "this tool call never happened" - same as an explicit user rejection.
    const execution = getExecution(task.pendingExecutionId);
    try {
      if (execution?.status === "pending_confirmation") rejectExecution(task.pendingExecutionId);
      else cancelExecution(task.pendingExecutionId);
    } catch {
      // Already finished, rejected, or cancelled elsewhere between the read above and this call -
      // nothing left to do.
    }
  }
  moveTo(TASK_LIFECYCLE, task, "cancelled");
  touch(task);
  // Fire-and-forget: cancelTask stays synchronous (its route calls it inline) - see
  // persistTasks/DEVELOPMENT.md for the same tradeoff made in toolManager.ts.
  void persistTasks(task.missionId).catch((err) => console.error("[orchestrator] persist failed:", err));
  return task;
}

/**
 * Rejects every request of this task still waiting for approval, whatever state the task is in.
 * cancelTask covers the request it knows about (pendingExecutionId), but a cancelled work order left
 * an nmap at pending_confirmation in the Needs-you queue (2026-12-05) - cancelTask refuses a task it
 * reads as finished, and the request outlived it. Nothing has run, so rejecting is the right end.
 */
export function rejectPendingRequests(taskId: string): void {
  const task = tasks.get(taskId);
  if (!task) return;
  for (const id of task.toolExecutionIds) {
    if (getExecution(id)?.status !== "pending_confirmation") continue;
    try {
      rejectExecution(id);
    } catch {
      // Confirmed or rejected elsewhere since the read above - nothing left to do.
    }
  }
}

export function getTask(id: string): OrchestratorTask | undefined {
  return tasks.get(id);
}

export function listTasks(missionId: string): OrchestratorTask[] {
  return missionTasks(missionId);
}
