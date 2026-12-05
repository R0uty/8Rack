/**
 * Reads tool requests out of an agent's plain-text reply (`{"tool": ..., "arguments": [...]}`), and spots a
 * reply that writes a finding, a verdict or a tool result as text instead of calling the tool.
 */
import type { ToolRequest } from "./types.js";

/** The fields only a tool's result carries. A model that has seen a few results will sometimes write
 * one itself - that names a tool too, but it's a claim about a run that never happened, not a request. */
export function isToolResultShape(parsed: object): boolean {
  return "tool" in parsed && ["success", "exitCode", "stdout"].some((field) => field in parsed);
}

export function tryParseCandidate(candidate: string): ToolRequest | undefined {
  try {
    const parsed = JSON.parse(candidate) as { tool?: unknown; arguments?: unknown };
    if (typeof parsed.tool !== "string" || isToolResultShape(parsed)) return undefined;
    const rawArgs = parsed.arguments ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.some((a) => a === null)) return undefined;
    // Local models routinely send ["-p", 80], or an unencoded object for create_finding's "JSON
    // object encoded as a string" argument. The intent is unambiguous, and not recognizing it would
    // silently turn the tool call into the task's "final answer".
    const args = rawArgs.map((a: unknown) => (typeof a === "string" ? a : typeof a === "object" ? JSON.stringify(a) : String(a)));
    return { tool: parsed.tool, arguments: args };
  } catch {
    // Not valid JSON, or not a tool-request shape.
  }
  return undefined;
}

/** Every top-level balanced {...} span in the text, in order - brace-counting that ignores braces
 * inside JSON strings. Not a JSON parser: tryParseCandidate decides whether a span is actually one. */
export function balancedObjectSpans(text: string): string[] {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (depth > 0 && c === '"') {
      inString = true;
    } else if (c === "{") {
      if (depth++ === 0) start = i;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      spans.push(text.slice(start, i + 1));
    }
  }
  return spans;
}

/**
 * Despite the preamble instructing "respond with ONLY the JSON object", models often still
 * prepend a sentence ("Sure, here's the call:") even when told not to. Try the strict case first
 * (whole reply, optionally fenced, is the JSON), then fall back to every balanced object in the reply
 * that is a tool request - models also routinely emit several calls at once, and all of them are
 * returned, in order and without exact repeats (see OrchestratorTask.queuedToolCalls).
 */
export function parseToolRequests(text: string): ToolRequest[] {
  const trimmed = text.trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const strict = tryParseCandidate(fence ? fence[1].trim() : trimmed);
  if (strict) return [strict];

  const requests = new Map<string, ToolRequest>();
  for (const span of balancedObjectSpans(trimmed)) {
    const candidate = tryParseCandidate(span);
    if (candidate) requests.set(JSON.stringify(candidate), candidate);
  }
  return [...requests.values()];
}

export function parseToolRequest(text: string): ToolRequest | undefined {
  return parseToolRequests(text)[0];
}

/** Whether a reply with no tool request in it is the model writing a tool's result itself - never a
 * final answer, even though it would otherwise read as one. */
export function claimsToolResult(reply: string): boolean {
  if (reply.includes("<tool_response>")) return true;
  return balancedObjectSpans(reply).some((span) => {
    try {
      const parsed: unknown = JSON.parse(span);
      return typeof parsed === "object" && parsed !== null && isToolResultShape(parsed);
    } catch {
      return false;
    }
  });
}

/** Whether a parsed JSON value is, or holds (one level down, e.g. {"findings": [...]}), a finding or a
 * verdict written out instead of passed to a tool. A tool request or result has a `tool` key; this
 * shape doesn't. */
export function writtenRecord(value: unknown, depth = 0): "finding" | "verdict" | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = writtenRecord(item, depth);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== "object" || value === null || "tool" in value) return undefined;
  if ("findingId" in value && "verdict" in value) return "verdict";
  if ("severity" in value && ("title" in value || "type" in value)) return "finding";
  if (depth > 0) return undefined;
  for (const nested of Object.values(value)) {
    const found = writtenRecord(nested, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * The note to send back when a reply that would end the task has written a finding or a verdict
 * instead of recording it, or undefined to let it end. Small models write findings as markdown JSON
 * with no tool call (one was an invented XSS), and validators reason to a verdict and stop in prose.
 * Either way nothing is recorded, and the next order starts from a gap. One more turn usually turns
 * it into a real call, and the note says to drop any claim no tool output shows.
 */
/** The first finding or verdict a reply writes out as JSON instead of passing to a tool, if any. */
export function writtenRecordIn(reply: string): "finding" | "verdict" | undefined {
  for (const span of balancedObjectSpans(reply)) {
    try {
      const written = writtenRecord(JSON.parse(span));
      if (written) return written;
    } catch {
      // Not JSON - prose with braces in it.
    }
  }
  return undefined;
}
