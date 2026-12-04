import { INTERESTING_PATH } from "./shared.js";
import type { ParsedFinding } from "../types/finding.js";

/** "200      GET       11l       28w      313c http://x/admin" (a redirect adds " => http://x/admin/"). */
const RESULT_LINE = /^(\d{3})\s+([A-Z]+)\s+\d+l\s+\d+w\s+(\d+)c\s+(https?:\/\/\S+)/;

/** feroxbuster `--quiet` result lines (the MCP catalog's default arguments). Like ffuf: each hit is a
 * directory, or an interesting file at medium when the path looks like source control, an env file
 * or a backup. The value is the full URL, which findingLocation.ts compares with ffuf's bare names.
 * Wildcard and message lines (WLD, MSG) don't match. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = RESULT_LINE.exec(line);
    if (!match) continue;
    const [, status, method, size, url] = match;
    let path: string;
    try {
      path = new URL(url).pathname;
    } catch {
      continue;
    }
    const interesting = INTERESTING_PATH.test(path);
    findings.push({
      type: interesting ? "interesting_file" : "directory",
      severity: interesting ? "medium" : "info",
      title: `${path} (${status})`,
      description: `feroxbuster discovered ${url} (status ${status})`,
      tool: "feroxbuster",
      confidence: 0.75,
      target,
      value: url,
      metadata: { status: Number(status), size: Number(size), method },
      evidence: line,
    });
  }
  return findings;
}
