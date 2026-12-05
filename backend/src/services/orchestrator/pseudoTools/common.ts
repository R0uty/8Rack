/**
 * Shared by the pseudo-tools: the result shape, argument parsing and the copied-placeholder refusal.
 */
import { ASSET_STATUSES, ASSET_TYPES } from "../../../types/asset.js";
import { FINDING_SEVERITIES, FINDING_TYPES } from "../../../types/finding.js";
import { EXAMPLE_PLACEHOLDERS } from "../toolNames.js";
import { truncateForTranscript } from "../transcript.js";

/** The refusal for a recording call that copied an example placeholder instead of filling it in. */
export function copiedExamplePlaceholder(tool: string, args: string[]): string | undefined {
  const text = args.join("\n");
  const copied = Object.values(EXAMPLE_PLACEHOLDERS).find((placeholder) => text.includes(placeholder));
  if (!copied) return undefined;
  return JSON.stringify({
    tool,
    status: "failed",
    success: false,
    message:
      `Not recorded: "${copied}" is a placeholder from the tool's example, not something you found. ` +
      "Fill in every field from this task's own tool output - if no output shows it, don't record it.",
  });
}

/** A pseudo-tool's successful result. Its text goes to the model once - an earlier version also sent
 * the same records as `parsedOutput`, doubling the tokens for no new information. */
export function pseudoToolResult(tool: string, stdout: string): string {
  return JSON.stringify({ tool, status: "completed", success: true, exitCode: 0, stdout: truncateForTranscript(stdout), stderr: "" });
}

export const VALID_FINDING_TYPES: readonly string[] = FINDING_TYPES;

export const VALID_SEVERITIES: readonly string[] = FINDING_SEVERITIES;

export const VALID_ASSET_TYPES: readonly string[] = ASSET_TYPES;

export const VALID_ASSET_STATUSES: readonly string[] = ASSET_STATUSES;

/** Parses a pseudo-tool's single JSON-string argument. `JSON.parse("null")`/`"[]"` succeed but aren't
 * the object every caller destructures - null would throw out of the tool-result error path. */
export function parseJsonObjectArg(toolId: string, raw: string | undefined): { obj: Record<string, unknown> } | { error: string } {
  if (!raw) return { error: `${toolId} requires a single-element array containing a JSON object string.` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: `${toolId}'s argument is not valid JSON.` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: `${toolId}'s argument must be a JSON object.` };
  }
  return { obj: parsed as Record<string, unknown> };
}
