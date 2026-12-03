import type { Finding, FindingStatus, FindingType } from "../types/finding.js";

/**
 * Where on the target a finding points, so two reports of one resource can be told apart from two
 * resources. The exact-match dedupe on ingest (findingsManager.ts#computeDedupeKey) keys on type, and the
 * same exposure arrives under different types: ffuf records `interesting_file ".env"`, an agent records
 * `potential_vulnerability "/.env"`, httpx records an `endpoint` with the full URL. A 7b validator handed
 * both in a query_findings list confirmed the second 5 of 5 times instead of calling it a duplicate.
 *
 * The same location is not the same issue - two different flaws on /search share it - so this only says
 * which findings to compare. The validator (told up front, factoryDirector.ts#validatorObjective) and the
 * human (FindingDetails) decide.
 */

/** Types whose target + value name a resource on a web target. Ports, services, technologies, domains
 * and CVEs have their own exact dedupe and no path to compare. */
const LOCATION_TYPES = new Set<FindingType>([
  "interesting_file",
  "directory",
  "endpoint",
  "api",
  "potential_vulnerability",
  "confirmed_vulnerability",
]);

/** ffuf and similar record a bare name ("admin", ".env") relative to the target. */
const RELATIVE_VALUE_TYPES = new Set<FindingType>(["interesting_file", "directory"]);

/** Statuses that settle a finding as not a separate real issue - nothing to compare against. */
const SETTLED_AS_NOT_REAL = new Set<FindingStatus>(["false_positive", "duplicate"]);

function firstToken(text: string): string {
  return text.trim().split(/\s+/)[0] ?? "";
}

function normalize(url: string): string {
  return url
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/\/+(?=\?|#|$)/, "");
}

/** The normalized resource a finding is about, or undefined when it doesn't name one. */
export function findingLocation(finding: Pick<Finding, "type" | "target" | "value">): string | undefined {
  if (!LOCATION_TYPES.has(finding.type)) return undefined;
  const value = firstToken(finding.value);
  const target = firstToken(finding.target);
  if (!value) return undefined;

  if (/^https?:\/\//i.test(value)) return normalize(value);
  const isPath = value.startsWith("/") || (RELATIVE_VALUE_TYPES.has(finding.type) && !/\s/.test(value));
  if (!isPath || !target) return undefined;
  return normalize(`${target.replace(/\/+$/, "")}/${value.replace(/^\/+/, "")}`);
}

/** Other findings in the same mission at the same location, oldest first - not ones already settled as
 * false positives or duplicates. */
export function sameLocationFindings(finding: Finding, missionFindings: Finding[]): Finding[] {
  const location = findingLocation(finding);
  if (!location) return [];
  return missionFindings
    .filter(
      (other) =>
        other.id !== finding.id &&
        other.missionId === finding.missionId &&
        !SETTLED_AS_NOT_REAL.has(other.status) &&
        findingLocation(other) === location,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
}
