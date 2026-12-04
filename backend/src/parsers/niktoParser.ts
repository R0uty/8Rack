import { technologyName } from "./shared.js";
import type { FindingSeverity, ParsedFinding } from "../types/finding.js";

/** "+ /path: message", optionally after an "OSVDB-1234: " id (nikto 2.1). */
const ITEM_LINE = /^\+\s+(?:[A-Z]+-[\w-]+:\s*)?(\/\S*?):\s+(.+)$/;
const SERVER_LINE = /^\+\s+Server:\s+(.+)$/;
const OUTDATED_LINE = /^\+\s+(\S+\/[\d.]+\S*) appears to be outdated/;
const SEE_ALSO = /\s*See:\s*(\S+)\s*$/;

function severityFor(path: string, message: string): FindingSeverity {
  if (/\.git|\.env|\.sql|backup|password|database|phpinfo|config/i.test(`${path} ${message}`)) return "medium";
  if (/directory indexing|directory listing/i.test(message)) return "low";
  return "info";
}

/** nikto's plain-text output with `-ask no -nointeractive` (the MCP catalog's default arguments): one
 * "+ " line per item. A path item becomes a potential vulnerability - most are missing headers or
 * default files, rated info - the Server line a technology, and an "appears to be outdated" line a low
 * potential vulnerability. Banner lines (Target IP, Start Time, ...) carry no path and are skipped. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();

    const server = SERVER_LINE.exec(line);
    if (server) {
      if (/no banner/i.test(server[1])) continue;
      const name = technologyName(server[1]);
      findings.push({
        type: "technology",
        severity: "info",
        title: name,
        description: `nikto saw the Server header "${server[1].trim()}" on ${target}`,
        tool: "nikto",
        confidence: 0.8,
        target,
        value: name,
        evidence: line,
      });
      continue;
    }

    const outdated = OUTDATED_LINE.exec(line);
    if (outdated) {
      const name = technologyName(outdated[1]);
      findings.push({
        type: "potential_vulnerability",
        severity: "low",
        title: `Outdated ${name}`,
        description: line.replace(/^\+\s+/, ""),
        tool: "nikto",
        confidence: 0.6,
        target,
        value: `outdated ${name}`,
        evidence: line,
      });
      continue;
    }

    const item = ITEM_LINE.exec(line);
    if (!item) continue;
    const [, path, rest] = item;
    const reference = SEE_ALSO.exec(rest)?.[1];
    const message = rest.replace(SEE_ALSO, "").trim();
    findings.push({
      type: "potential_vulnerability",
      severity: severityFor(path, message),
      title: `${path}: ${message.length > 90 ? `${message.slice(0, 87)}...` : message}`,
      description: `nikto reported on ${target}: ${message}`,
      tool: "nikto",
      confidence: 0.6,
      target,
      // The path first, so findingLocation.ts places it on the target; the message keeps two items at
      // one path (two missing headers on "/") apart.
      value: `${path} ${message}`,
      metadata: reference ? { reference } : undefined,
      evidence: line,
    });
  }

  return findings;
}
