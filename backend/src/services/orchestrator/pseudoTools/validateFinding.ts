/**
 * validate_finding: the Vulnerability Validator's verdict on a finding (findingsManager.ts#validateFinding).
 */
import type { Finding, FindingSeverity } from "../../../types/finding.js";
import { getFinding, validateFinding } from "../../findingsManager.js";
import { getExecution } from "../../toolManager.js";
import { CREATE_FINDING_TOOL, VALIDATE_FINDING_TOOL, VALIDATOR_AGENT_ID } from "../toolNames.js";
import type { OrchestratorTask } from "../types.js";
import { VALID_SEVERITIES, copiedExamplePlaceholder, parseJsonObjectArg, pseudoToolResult } from "./common.js";

export const VALID_VALIDATION_VERDICTS = ["confirmed", "false_positive", "duplicate"] as const;

export type ValidationVerdict = (typeof VALID_VALIDATION_VERDICTS)[number];

export interface ValidateFindingInput {
  findingId: string;
  verdict: ValidationVerdict;
  severity?: FindingSeverity;
  notes: string;
  /** The earlier finding this one repeats - required for a "duplicate" verdict. */
  duplicateOf?: string;
}

export const FINDING_ID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The finding a "duplicate" verdict repeats, or undefined when it names none that qualifies. `duplicateOf`
 * when given; otherwise the one other finding id the notes name. A 7b validator told which finding was
 * already confirmed at the same place wrote "a duplicate of 'Exposed .env file' (id: ...)" in its notes 5
 * of 5 times and left duplicateOf out - and, refused for that, switched to an invented false_positive.
 * Taking the id from the notes stays grounded: it still has to be another finding in this mission, and
 * notes naming two candidates are refused rather than guessed between.
 */
export function resolveDuplicateOf(
  findingId: string,
  duplicateOf: string | undefined,
  notes: string,
  isOtherMissionFinding: (id: string) => boolean,
): string | undefined {
  if (duplicateOf !== undefined) return isOtherMissionFinding(duplicateOf) ? duplicateOf : undefined;
  const named = [...new Set((notes.match(FINDING_ID_PATTERN) ?? []).map((id) => id.toLowerCase()))].filter(
    (id) => id !== findingId.toLowerCase() && isOtherMissionFinding(id),
  );
  return named.length === 1 ? named[0] : undefined;
}

/** The refusal for a "duplicate" verdict resolveDuplicateOf found nothing for. */
export function duplicateRefusal(duplicateOf: string | undefined): string {
  return duplicateOf !== undefined
    ? `Not recorded: "duplicateOf" must be the id of another finding in this mission, and "${duplicateOf}" isn't. ` +
        'Check the id with query_findings and send the verdict again; if no earlier finding is the same issue, judge this one on its own.'
    : 'Not recorded: a "duplicate" verdict needs the earlier finding\'s id in "duplicateOf", next to "verdict" in the same ' +
        'object - e.g. {"findingId": "<this finding>", "verdict": "duplicate", "duplicateOf": "<the earlier finding>", "notes": "..."}. ' +
        "Send the same verdict again with it.";
}

/**
 * The refusal for a duplicate of a finding rated below this one, or undefined when the ratings allow it.
 * Naming confirmed findings at the same location in the validator's objective got a 7b model to mark real
 * repeats (10 of 10), but it also called a high "uploaded HTML runs script in /uploads/" a duplicate of the
 * directory listing there in 3 of 10 samples - hiding a real issue behind a lesser one. A real repeat is
 * rated like what it repeats; one rated higher is at least partly something else. Refusing it costs only
 * the milder failure (a true repeat stays confirmed, and a human sees the pair).
 */
export function duplicateSeverityRefusal(
  thisSeverity: FindingSeverity,
  original: Pick<Finding, "title" | "severity">,
): string | undefined {
  if (VALID_SEVERITIES.indexOf(original.severity) >= VALID_SEVERITIES.indexOf(thisSeverity)) return undefined;
  return (
    `Not recorded: "${original.title}" is rated ${original.severity}, lower than this finding's ${thisSeverity}, so this isn't ` +
    "just a repeat of it. If it's a different issue at the same place, judge it on its own from your tool output."
  );
}

/** Why validate_finding would refuse these arguments before looking at any finding, or undefined if it
 * wouldn't - what the compliance harness replays to a model, as a real task would. */
export function validateFindingArgsError(args: string[]): string | undefined {
  const parsed = parseValidateFindingArgs(args);
  return "error" in parsed ? parsed.error : undefined;
}

/** Parses/validates the validate_finding pseudo-tool's single JSON-string argument, mirroring
 * parseCreateFindingArgs/parseUpsertAssetArgs's shape/error-reporting convention exactly. */
export function parseValidateFindingArgs(args: string[]): { input: ValidateFindingInput } | { error: string } {
  const parsedArg = parseJsonObjectArg(VALIDATE_FINDING_TOOL, args[0]);
  if ("error" in parsedArg) return parsedArg;
  const { obj } = parsedArg;

  const { findingId, verdict, severity, notes, duplicateOf } = obj;

  if (typeof findingId !== "string" || !findingId.trim()) return { error: '"findingId" is required.' };
  if (typeof verdict !== "string" || !VALID_VALIDATION_VERDICTS.includes(verdict as ValidationVerdict)) {
    return { error: `"verdict" must be one of: ${VALID_VALIDATION_VERDICTS.join(", ")}.` };
  }
  if (severity !== undefined && (typeof severity !== "string" || !VALID_SEVERITIES.includes(severity as FindingSeverity))) {
    return { error: `"severity" must be one of: ${VALID_SEVERITIES.join(", ")}.` };
  }
  if (typeof notes !== "string" || !notes.trim()) return { error: '"notes" is required - explain your reasoning.' };
  if (duplicateOf !== undefined && typeof duplicateOf !== "string") return { error: '"duplicateOf" must be a finding id.' };

  return {
    input: {
      findingId,
      verdict: verdict as ValidationVerdict,
      severity: severity as FindingSeverity | undefined,
      notes,
      ...(verdict === "duplicate" && typeof duplicateOf === "string" && duplicateOf.trim() ? { duplicateOf: duplicateOf.trim() } : {}),
    },
  };
}

/**
 * Runs the validate_finding pseudo-tool - parses/validates the agent's JSON payload, confirms the
 * finding actually belongs to this mission (an agent can't validate a finding it just guessed the id
 * of from another mission), and records the verdict via findingsManager.ts#validateFinding, same
 * tool-result envelope shape as every other pseudo-tool.
 */
export async function runValidateFinding(task: OrchestratorTask, args: string[]): Promise<string> {
  const { missionId, agentId } = task;
  if (agentId !== VALIDATOR_AGENT_ID) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: `${VALIDATE_FINDING_TOOL} is only available to the validator - record what you found with ${CREATE_FINDING_TOOL} instead.`,
    });
  }
  const copied = copiedExamplePlaceholder(VALIDATE_FINDING_TOOL, args);
  if (copied) return copied;
  const parsed = parseValidateFindingArgs(args);
  if ("error" in parsed) {
    return JSON.stringify({ tool: VALIDATE_FINDING_TOOL, status: "failed", success: false, message: parsed.error });
  }

  const existing = getFinding(parsed.input.findingId);
  if (!existing || existing.missionId !== missionId) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: `No finding "${parsed.input.findingId}" was found for this mission.`,
    });
  }
  // create_finding stamps the creating agent as `tool` - an agent grading its own claim is exactly
  // the "AI marks its own output confirmed" the validation pipeline exists to prevent, and a
  // prompt-injected agent could otherwise log and confirm a finding in two steps.
  if (existing.source === "agent" && existing.tool === agentId) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: "An agent can't validate a finding it created itself - leave it for the validator or a human.",
    });
  }

  // A 7b validator called an exposed .env "a duplicate of an existing confirmed finding" in 4 of 10
  // samples with no other finding in the mission. A duplicate has to name what it repeats, and that has
  // to be a different finding in this mission.
  let duplicateOf: string | undefined;
  if (parsed.input.verdict === "duplicate") {
    duplicateOf = resolveDuplicateOf(existing.id, parsed.input.duplicateOf, parsed.input.notes, (id) => {
      const other = getFinding(id);
      return !!other && other.missionId === missionId && other.id !== existing.id;
    });
    if (duplicateOf === undefined) {
      return JSON.stringify({ tool: VALIDATE_FINDING_TOOL, status: "failed", success: false, message: duplicateRefusal(parsed.input.duplicateOf) });
    }
    const lower = duplicateSeverityRefusal(parsed.input.severity ?? existing.severity, getFinding(duplicateOf)!);
    if (lower) return JSON.stringify({ tool: VALIDATE_FINDING_TOOL, status: "failed", success: false, message: lower });
  }

  try {
    // The real runs this task completed or was handed (an identical earlier run's recorded output) -
    // what the verdict can rest on. None means the agent judged from the finding's own text alone,
    // which the UI shows as unverified.
    const ranExecutionIds = [...new Set([...task.toolExecutionIds, ...(task.reusedExecutionIds ?? [])])].filter(
      (id) => getExecution(id)?.status === "completed",
    );
    // A confirmation is what puts a finding in front of a program as real, so it has to rest on a run.
    // Small local models confirmed from the finding's own text (a misidentified `ppp?` service, an
    // "Outdated Python" as high); refuse that and say what to do instead. Refuting stays allowed
    // without a run - it only keeps a claim out of the report.
    if (parsed.input.verdict === "confirmed" && ranExecutionIds.length === 0) {
      return JSON.stringify({
        tool: VALIDATE_FINDING_TOOL,
        status: "failed",
        success: false,
        message:
          'Not recorded: "confirmed" needs a completed tool run in this task that reproduces the finding. ' +
          "Request a tool that checks it first, then record your verdict from its output. If you can't " +
          'reproduce it, record "false_positive" or "duplicate" with your reasoning instead.',
      });
    }
    const finding = await validateFinding(
      parsed.input.findingId,
      agentId,
      parsed.input.verdict,
      parsed.input.notes,
      parsed.input.severity,
      ranExecutionIds,
      duplicateOf,
    );
    return pseudoToolResult(VALIDATE_FINDING_TOOL, `Finding ${finding.id} marked "${finding.status}" by ${agentId}`);
  } catch (err) {
    return JSON.stringify({
      tool: VALIDATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Failed to validate finding",
    });
  }
}
