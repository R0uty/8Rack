import type { Finding } from "../types/finding";

export interface ReportSelection {
  /** What the one-click report takes, oldest first. */
  ids: string[];
  /** Confirmed findings left out because no recorded run backs them. */
  unbacked: number;
  /** Confirmed findings left out as likely repeats of an earlier one in the report. */
  repeats: number;
}

/**
 * Which confirmed findings the dashboard's one-click report takes. Two kinds are left out, and a human can
 * still pick either on the Findings page:
 * - one no recorded run backs (`backedByRun`), which would put an unchecked claim in the report;
 * - one at the same place on the target as an earlier finding already taken, and rated the same
 *   (`sameLocationAs`, backend findingLocation.ts). The same resource arrives under different types (ffuf's
 *   ".env", an agent's "/.env"), and a pair the validator didn't settle as a duplicate would be reported
 *   twice. A different rating at the same place is more likely a different issue, so it stays - the same
 *   rule the backend uses to refuse a duplicate verdict (orchestrator.ts#duplicateSeverityRefusal).
 */
export function selectForReport(findings: Finding[]): ReportSelection {
  const confirmed = findings.filter((f) => f.status === "confirmed").sort((a, b) => a.createdAt - b.createdAt);
  const taken: Finding[] = [];
  let unbacked = 0;
  let repeats = 0;
  for (const f of confirmed) {
    if (f.backedByRun === false) {
      unbacked++;
      continue;
    }
    const same = new Set(f.sameLocationAs ?? []);
    if (taken.some((t) => same.has(t.id) && t.severity === f.severity)) {
      repeats++;
      continue;
    }
    taken.push(f);
  }
  return { ids: taken.map((f) => f.id), unbacked, repeats };
}
