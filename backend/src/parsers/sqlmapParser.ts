import { withoutQuery } from "./shared.js";
import type { ParsedFinding } from "../types/finding.js";

const SECTION_START = /(identified|resumed) the following injection point/;
const PARAMETER_LINE = /^Parameter:\s*(.+?)\s+\(([^)]+)\)\s*$/;
const DBMS_LINE = /back-end DBMS:\s*(.+)$/;

interface InjectionPoint {
  parameter: string;
  place: string;
  types: string[];
  titles: string[];
  payloads: string[];
  lines: string[];
}

/** sqlmap's `--batch` output. sqlmap only prints the "identified the following injection point(s)"
 * block (or "resumed ..." from a stored session) once it has a working payload, so each "Parameter:"
 * there becomes a high potential vulnerability carrying the techniques and payloads sqlmap used - still
 * potential, because confirming is a validator's or a human's call. The back-end DBMS line becomes a
 * technology. Anything sqlmap only suspected ("might be injectable") is left out. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const points: InjectionPoint[] = [];
  let inSection = false;
  let current: InjectionPoint | undefined;
  let dbms: string | undefined;

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const dbmsMatch = DBMS_LINE.exec(line);
    if (dbmsMatch) dbms = dbmsMatch[1].trim();

    if (SECTION_START.test(line)) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    // The block is fenced by "---" lines; the second one closes it.
    if (line === "---") {
      if (current) {
        inSection = false;
        current = undefined;
      }
      continue;
    }

    const param = PARAMETER_LINE.exec(line);
    if (param) {
      current = { parameter: param[1], place: param[2], types: [], titles: [], payloads: [], lines: [line] };
      points.push(current);
      continue;
    }
    if (!current || !line) continue;
    current.lines.push(line);
    const [key, ...valueParts] = line.split(":");
    const value = valueParts.join(":").trim();
    if (key === "Type") current.types.push(value);
    else if (key === "Title") current.titles.push(value);
    else if (key === "Payload") current.payloads.push(value);
  }

  const base = withoutQuery(target);
  const findings: ParsedFinding[] = points.map((p) => {
    const plainName = /^[\w.[\]-]+$/.test(p.parameter);
    return {
      type: "potential_vulnerability",
      severity: "high",
      title: `SQL injection in ${p.place} parameter ${p.parameter}`,
      description:
        `sqlmap found ${p.place} parameter "${p.parameter}" of ${base} injectable` +
        (p.types.length ? ` (${p.types.join(", ")})` : "") +
        (dbms ? `; back-end DBMS: ${dbms}` : "") +
        ".",
      tool: "sqlmap",
      confidence: 0.9,
      target,
      // URL and parameter first, so findingLocation.ts puts it where an agent's "/item.php?id" lands.
      value: plainName ? `${base}?${p.parameter}` : `${base} ${p.place} ${p.parameter}`,
      parameter: p.parameter,
      metadata: { place: p.place, techniques: p.types, titles: p.titles, payloads: p.payloads, dbms },
      evidence: p.lines.join("\n"),
    };
  });

  if (dbms) {
    // "MySQL >= 5.0.12" - sqlmap gives a range, not a version, so the product name alone.
    const name = dbms.split(/\s*(?:>=|<=|<|>|=|,)\s*/)[0].trim();
    findings.push({
      type: "technology",
      severity: "info",
      title: name,
      description: `sqlmap identified the back-end DBMS of ${base} as ${dbms}`,
      tool: "sqlmap",
      confidence: 0.8,
      target,
      value: name,
      metadata: { reported: dbms },
      evidence: `back-end DBMS: ${dbms}`,
    });
  }

  return findings;
}
