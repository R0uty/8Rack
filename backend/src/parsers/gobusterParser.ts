import { INTERESTING_PATH } from "./shared.js";
import type { ParsedFinding } from "../types/finding.js";

/** "/admin                (Status: 301) [Size: 312] [--> http://x/admin/]" */
const RESULT_LINE = /^(\/?[^\s(]+)\s+\(Status:\s*(\d{3})\)(?:\s+\[Size:\s*(\d+)\])?/;

/** gobuster dir mode result lines. Like ffuf: a directory, or an interesting file at medium when the
 * path looks like source control, an env file or a backup. Other modes (dns, vhost) record nothing. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  const base = target.replace(/\/+$/, "");
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = RESULT_LINE.exec(line);
    if (!match) continue;
    const [, path, status, size] = match;
    const interesting = INTERESTING_PATH.test(path);
    findings.push({
      type: interesting ? "interesting_file" : "directory",
      severity: interesting ? "medium" : "info",
      title: `${path} (${status})`,
      description: `gobuster discovered "${path}" on ${base} (status ${status})`,
      tool: "gobuster",
      confidence: 0.75,
      target: base,
      value: path,
      metadata: { status: Number(status), size: size ? Number(size) : undefined },
      evidence: line,
    });
  }
  return findings;
}
