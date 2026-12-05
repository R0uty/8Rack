/**
 * The Orchestrator's task and tool-request shapes, shared by the lifecycle (orchestrator.ts) and every
 * module under orchestrator/.
 */
import type { ChatMessage } from "../../types/ollama.js";

/** Called with each piece of the agent's reply text as it streams in, for a live "thinking" UX. */
export type ChunkListener = (content: string) => void;

export type TaskStatus =
  | "running"
  | "waiting_confirmation"
  | "waiting_guidance"
  | "completed"
  | "failed"
  | "cancelled"
  | "max_executions_reached"
  | "max_time_reached";

export interface ToolRequest {
  tool: string;
  arguments: string[];
}

export interface OrchestratorTask {
  id: string;
  missionId: string;
  agentId: string;
  /** Overrides the agent's configured model for every step of this task - the agent's own model
   * stays its default; this is a per-task choice made at creation time. */
  model?: string;
  objective: string;
  /** user/assistant/tool turns only — the agent's systemPrompt + tools preamble are injected fresh each call. */
  messages: ChatMessage[];
  status: TaskStatus;
  toolExecutionIds: string[];
  /** Every tool call attempted, record-only ones included. */
  toolCallCount: number;
  /** The share of `toolCallCount` that went to RECORDING_TOOLS, which have their own cap. Missing on
   * tasks saved before it existed, where every call counted against MAX_ORCHESTRATOR_TOOL_CALLS. */
  recordCallCount?: number;
  /** How many times this task's final reply was sent back because it wrote a finding or verdict as
   * text instead of recording it (see recordingCorrection). Capped by MAX_RECORDING_CORRECTIONS. */
  recordingCorrections?: number;
  /** Further calls from a reply that requested several, run in order before the model is asked
   * again. Dropped when a human rejects one, a run fails or a human steers the task, since those
   * change what the agent should do next. */
  queuedToolCalls?: ToolRequest[];
  pendingExecutionId?: string;
  /** Earlier runs in this mission whose recorded output answered one of this task's requests instead
   * of running the same command again (see findReusableRun). A verdict can rest on them too. */
  reusedExecutionIds?: string[];
  finalResponse?: string;
  error?: string;
  /** Time spent actually generating, accumulated across every advance() run - what
   * env.maxOrchestratorTaskTimeMs bounds. Wall-clock age would count however long the task sat
   * waiting on a human: a tool approved 11 minutes after it was requested could never continue. */
  activeMs?: number;
  createdAt: number;
  updatedAt: number;
}
