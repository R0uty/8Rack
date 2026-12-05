/**
 * lookup_cves: known CVEs for a technology, from NVD (cveLookup.ts).
 */
import type { Finding } from "../../../types/finding.js";
import { getTechnologies, lookupCvesByKeyword } from "../../findingsManager.js";
import { LOOKUP_CVES_TOOL } from "../toolNames.js";
import { pseudoToolResult } from "./common.js";

export function formatCveResults(results: Finding[]): string {
  if (results.length === 0) return "(no CVEs found)";
  return results
    .map((f) => {
      const score = f.metadata?.cvssScore;
      return `${f.value} [${f.severity}${typeof score === "number" ? `, CVSS ${score}` : ""}] - ${f.description}`;
    })
    .join("\n");
}

/**
 * Runs the lookup_cves pseudo-tool - unlike runKnowledgeBaseSearch/runFindingsQuery this makes a
 * real network request (see services/cveLookup.ts) and is genuinely async, but is otherwise the
 * same shape/rationale: a tool-result message body the existing generic tool-result UI renders
 * with zero frontend changes. Best-effort links the lookup to an existing technology finding
 * sharing the same product name (case-insensitively) so the resulting CVE findings get a real
 * target instead of "unknown".
 */
export async function runLookupCves(missionId: string, args: string[]): Promise<string> {
  const keyword = args[0]?.trim();
  if (!keyword) {
    return JSON.stringify({
      tool: LOOKUP_CVES_TOOL,
      status: "failed",
      success: false,
      message: `${LOOKUP_CVES_TOOL} requires a product name in arguments, e.g. ["nginx"].`,
    });
  }

  const match = getTechnologies(missionId).find((f) => f.title.toLowerCase() === keyword.toLowerCase());
  const target = match?.target ?? "unknown";

  try {
    const results = await lookupCvesByKeyword(missionId, keyword, target);
    return pseudoToolResult(LOOKUP_CVES_TOOL, formatCveResults(results));
  } catch (err) {
    return JSON.stringify({
      tool: LOOKUP_CVES_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "CVE lookup failed",
    });
  }
}
