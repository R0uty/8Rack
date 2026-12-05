/**
 * Keeps what a tool result adds to an agent's transcript within bounds.
 */


/**
 * Bounds how much of a single tool result lands in the (unboundedly-resent, persisted-forever)
 * task transcript - a completely different concern from toolExecutor.ts's own
 * DEFAULT_MAX_OUTPUT_BYTES (1MB per stream), which only bounds one execution's own memory/streamed
 * output. Every past tool result gets resent to the model on every subsequent advance() call, and
 * orchestrator-tasks.json persists the whole thing verbatim - a handful of large-output tool calls
 * (nmap, ffuf, a big directory listing) could otherwise make a single task's transcript multiple
 * megabytes. `env.maxOrchestratorToolCalls` already caps how many such results one task can ever
 * accumulate, so bounding *each* one is what actually bounds the total.
 */
export const MAX_TRANSCRIPT_FIELD_BYTES = 4000;

/** Truncates on a UTF-8 byte boundary (not just a character count) so a multi-byte character
 * straddling the cut point can't corrupt the output - Buffer's own decoding replaces a partial
 * trailing sequence with U+FFFD rather than throwing, which is an acceptable cosmetic artifact
 * right at a truncation boundary that already says "truncated" a few characters later. */
export function truncateForTranscript(text: string, maxBytes = MAX_TRANSCRIPT_FIELD_BYTES): string {
  const buf = Buffer.from(text, "utf-8");
  if (buf.byteLength <= maxBytes) return text;
  return `${buf.subarray(0, maxBytes).toString("utf-8")}\n...[truncated, showing ${maxBytes} of ${buf.byteLength} bytes]`;
}

/** Same bound, shape-aware: an array (the "lines" parser's output - subfinder/httpx/etc, easily
 * thousands of entries) is capped by item count rather than serialized bytes, since a list of short
 * lines needs a very different cap than a blob of text does. A string is truncated the same way as
 * stdout/stderr. Any other JSON-serializable shape (an object, from the "json" parser) falls back
 * to a byte-capped serialized form if it's actually over the limit - changes its shape from object
 * to string on truncation, which is fine since this only ever feeds back into an already-stringified
 * ChatMessage.content, never re-parsed as structured data downstream. */
export const MAX_TRANSCRIPT_ARRAY_ITEMS = 200;

export function truncateParsedOutputForTranscript(parsedOutput: unknown): unknown {
  if (Array.isArray(parsedOutput)) {
    if (parsedOutput.length <= MAX_TRANSCRIPT_ARRAY_ITEMS) return parsedOutput;
    return [
      ...parsedOutput.slice(0, MAX_TRANSCRIPT_ARRAY_ITEMS),
      `...[truncated, showing ${MAX_TRANSCRIPT_ARRAY_ITEMS} of ${parsedOutput.length} items]`,
    ];
  }
  if (typeof parsedOutput === "string") return truncateForTranscript(parsedOutput);
  if (parsedOutput !== null && typeof parsedOutput === "object") {
    const serialized = JSON.stringify(parsedOutput);
    return Buffer.byteLength(serialized, "utf-8") <= MAX_TRANSCRIPT_FIELD_BYTES
      ? parsedOutput
      : truncateForTranscript(serialized);
  }
  return parsedOutput; // number/boolean/undefined/null - never large
}
