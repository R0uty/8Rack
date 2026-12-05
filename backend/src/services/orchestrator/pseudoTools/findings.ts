/**
 * query_findings and create_finding: read and record the mission's findings (findingsManager.ts).
 */
import type { Finding, FindingCreateInput, FindingSeverity, FindingType } from "../../../types/finding.js";
import { createAgentFinding, getMissionFindings } from "../../findingsManager.js";
import { executionContaining } from "../../reportEvidence.js";
import { listExecutions } from "../../toolManager.js";
import { CREATE_FINDING_TOOL, QUERY_FINDINGS_TOOL } from "../toolNames.js";
import {
  VALID_FINDING_TYPES,
  VALID_SEVERITIES,
  copiedExamplePlaceholder,
  parseJsonObjectArg,
  pseudoToolResult,
} from "./common.js";

export function formatFindingsResults(results: Finding[]): string {
  if (results.length === 0) return "(no findings recorded yet)";
  return results
    .map((f) => `${f.id} [${f.severity}] ${f.type} — ${f.title} (target: ${f.target}, value: ${f.value}, status: ${f.status})`)
    .join("\n");
}

export const MAX_EVIDENCE_CHARS = 600;

/** One finding in full - what a validator needs to judge it, which the one-line list leaves out. */
export function formatFindingDetail(f: Finding): string {
  const clip = (text: string) => (text.length > MAX_EVIDENCE_CHARS ? `${text.slice(0, MAX_EVIDENCE_CHARS)}…` : text);
  const lines = [
    `${f.title} (id: ${f.id})`,
    `type: ${f.type}, severity: ${f.severity}, status: ${f.status}, confidence: ${f.confidence}, source: ${f.source} (${f.tool})`,
    `target: ${f.target}`,
    `value: ${f.value}`,
    ...(f.parameter ? [`parameter: ${f.parameter}`] : []),
    `description: ${f.description}`,
    ...(f.impact ? [`impact: ${f.impact}`] : []),
    ...(f.reproductionSteps ? [`reproduction steps: ${f.reproductionSteps}`] : []),
    `evidence (${f.evidence.length}):`,
    ...f.evidence.map((e) => `- ${e.type}${e.executionId ? ` from execution ${e.executionId}` : ""}${e.agentId ? ` by ${e.agentId}` : ""}: ${clip(e.content)}`),
  ];
  return lines.join("\n");
}

/**
 * Runs the query_findings pseudo-tool, same shape/rationale as runKnowledgeBaseSearch above -
 * returns a tool-result message body shaped like every other tool result so the existing
 * generic tool-result UI renders it with zero frontend changes.
 */
export function runFindingsQuery(missionId: string, args: string[]): string {
  const filter = args[0]?.trim();
  const byId = filter ? getMissionFindings(missionId).find((f) => f.id === filter) : undefined;
  if (byId) return pseudoToolResult(QUERY_FINDINGS_TOOL, formatFindingDetail(byId));

  if (filter && !VALID_FINDING_TYPES.includes(filter as FindingType)) {
    return JSON.stringify({
      tool: QUERY_FINDINGS_TOOL,
      status: "failed",
      success: false,
      message: `"${filter}" isn't a finding id in this mission or a known finding type. Valid types: ${VALID_FINDING_TYPES.join(", ")}.`,
    });
  }

  const results = filter ? getMissionFindings(missionId).filter((f) => f.type === filter) : getMissionFindings(missionId);
  return pseudoToolResult(QUERY_FINDINGS_TOOL, formatFindingsResults(results));
}

/** Parses/validates the create_finding pseudo-tool's single JSON-string argument into a
 * FindingCreateInput, or returns an error string explaining exactly what's wrong - fed back to the
 * agent as a tool result, same recover-and-retry loop as an invalid ExecTool argument. */
export function parseCreateFindingArgs(args: string[]): { input: FindingCreateInput } | { error: string } {
  const parsedArg = parseJsonObjectArg(CREATE_FINDING_TOOL, args[0]);
  if ("error" in parsedArg) return parsedArg;
  const { obj } = parsedArg;

  const { type, severity, title, description, target, value, parameter, impact, reproductionSteps, evidence, confidence, tags } =
    obj;

  if (typeof type !== "string" || !VALID_FINDING_TYPES.includes(type as FindingType)) {
    return { error: `"type" must be one of: ${VALID_FINDING_TYPES.join(", ")}.` };
  }
  if (type === "confirmed_vulnerability") {
    return {
      error:
        'type "confirmed_vulnerability" cannot be set directly - use "potential_vulnerability"; a human/validator promotes it.',
    };
  }
  if (typeof severity !== "string" || !VALID_SEVERITIES.includes(severity as FindingSeverity)) {
    return { error: `"severity" must be one of: ${VALID_SEVERITIES.join(", ")}.` };
  }
  if (typeof title !== "string" || !title.trim()) return { error: '"title" is required.' };
  if (typeof description !== "string") return { error: '"description" is required.' };
  if (typeof target !== "string" || !target.trim()) return { error: '"target" is required.' };
  if (typeof value !== "string" || !value.trim()) return { error: '"value" is required.' };
  if (parameter !== undefined && typeof parameter !== "string") return { error: '"parameter" must be a string.' };
  if (impact !== undefined && typeof impact !== "string") return { error: '"impact" must be a string.' };
  if (reproductionSteps !== undefined && typeof reproductionSteps !== "string") {
    return { error: '"reproductionSteps" must be a string.' };
  }
  if (evidence !== undefined && typeof evidence !== "string") return { error: '"evidence" must be a string.' };
  if (confidence !== undefined && typeof confidence !== "number") return { error: '"confidence" must be a number.' };
  if (tags !== undefined && !(Array.isArray(tags) && tags.every((t) => typeof t === "string"))) {
    return { error: '"tags" must be an array of strings.' };
  }

  return {
    input: {
      type: type as FindingType,
      severity: severity as FindingSeverity,
      title,
      description,
      target,
      value,
      parameter: parameter as string | undefined,
      impact: impact as string | undefined,
      reproductionSteps: reproductionSteps as string | undefined,
      evidence: evidence as string | undefined,
      confidence: confidence as number | undefined,
      tags: tags as string[] | undefined,
    },
  };
}

/**
 * Runs the create_finding pseudo-tool - parses/validates the agent's JSON payload and records a
 * real Finding via findingsManager.ts#createAgentFinding, same tool-result envelope shape as every
 * other pseudo-tool.
 */
/**
 * The refusal for an agent finding whose evidence no recorded tool output contains. A 7b Web Analyzer
 * recorded findings nothing it ran showed; labelling them "No run" afterwards kept them out of reports
 * but not out of the mission. Quoting real output is the one thing a model can't fake here: the text
 * has to be in what 8Rack recorded (reportEvidence.ts#quotedIn, the same check reports use).
 */
export function ungroundedFindingRefusal(evidence: string | undefined): string {
  return (
    "Not recorded: a finding needs \"evidence\" copied exactly from the output of a tool run in this mission - " +
    "whole lines, character for character. " +
    (evidence?.trim() ? "No tool output in this mission contains the evidence you gave. " : "You gave no evidence. ") +
    "Copy the lines that show it from the output above. If no output you have shows it, don't record it - " +
    "run a tool that would show it first."
  );
}

export async function runCreateFinding(missionId: string, agentId: string, args: string[]): Promise<string> {
  const copied = copiedExamplePlaceholder(CREATE_FINDING_TOOL, args);
  if (copied) return copied;
  const parsed = parseCreateFindingArgs(args);
  if ("error" in parsed) {
    return JSON.stringify({ tool: CREATE_FINDING_TOOL, status: "failed", success: false, message: parsed.error });
  }
  const evidence = parsed.input.evidence;
  const backing = evidence
    ? executionContaining(evidence, listExecutions(missionId).filter((e) => e.status === "completed"))
    : undefined;
  if (!backing) {
    return JSON.stringify({ tool: CREATE_FINDING_TOOL, status: "failed", success: false, message: ungroundedFindingRefusal(evidence) });
  }

  try {
    const finding = await createAgentFinding(missionId, agentId, parsed.input, backing.id);
    return pseudoToolResult(CREATE_FINDING_TOOL, `Finding recorded: [${finding.severity}] ${finding.title} (id: ${finding.id})`);
  } catch (err) {
    return JSON.stringify({
      tool: CREATE_FINDING_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Failed to create finding",
    });
  }
}
