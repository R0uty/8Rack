import { withoutQuery } from "./shared.js";
import type { ParsedFinding } from "../types/finding.js";

const FOUND_LINE = /Parameters? found:\s*(.+)$/i;
const DETECTED_LINE = /parameter detected:\s*([^,\s]+)/i;

/** arjun's result lines: "[+] Parameters found: debug, q" at the end, or one "parameter detected:
 * debug, based on: ..." per hit. Each parameter becomes an info endpoint at "<url>?<name>", so
 * findingLocation.ts keeps two parameters on one page apart. A hidden parameter is attack surface,
 * not a bug. */
export function parse(stdout: string, target: string, method = "GET"): ParsedFinding[] {
  const names = new Map<string, string>();
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const found = FOUND_LINE.exec(line);
    if (found) {
      for (const name of found[1].split(/[,\s]+/).filter(Boolean)) if (!names.has(name)) names.set(name, line);
      continue;
    }
    const detected = DETECTED_LINE.exec(line);
    if (detected && !names.has(detected[1])) names.set(detected[1], line);
  }

  const base = withoutQuery(target);
  return [...names.entries()]
    .filter(([name]) => /^[\w.[\]-]+$/.test(name))
    .map(([name, line]) => ({
      type: "endpoint",
      severity: "info",
      title: `Hidden parameter "${name}" on ${base}`,
      description: `arjun found that ${base} accepts the ${method} parameter "${name}"`,
      tool: "arjun",
      confidence: 0.7,
      target,
      value: `${base}?${name}`,
      parameter: name,
      metadata: { method },
      evidence: line,
    }));
}
