import { withoutQuery } from "./shared.js";
import type { FindingSeverity, ParsedFinding } from "../types/finding.js";

/** "[POC][V][GET][inHTML-URL] https://..." - the brackets after [POC] vary between dalfox versions; the
 * first is always the kind. */
const POC_LINE = /\[POC\]((?:\[[^\]]*\])+)\s+(https?:\/\/\S+)/;
const METHOD = /^(GET|POST|PUT|PATCH|DELETE)$/;

const KINDS: Record<string, { label: string; severity: FindingSeverity; confidence: number }> = {
  V: { label: "verified XSS", severity: "high", confidence: 0.9 },
  R: { label: "reflected payload", severity: "medium", confidence: 0.6 },
  G: { label: "pattern match", severity: "low", confidence: 0.4 },
};

/** The one query parameter whose value carries the payload, if exactly one does. */
function payloadParameter(url: string): string | undefined {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return undefined;
  }
  const carrying = [...params.entries()].filter(([, v]) => /[<>"']|alert|prompt|confirm/i.test(v)).map(([k]) => k);
  return carrying.length === 1 ? carrying[0] : undefined;
}

/** dalfox's PoC lines. [V] is a payload dalfox saw execute in a headless browser; [R] a payload
 * reflected unescaped, not seen running; [G] a grep hit (an error string or similar), not XSS itself.
 * Each is a potential vulnerability at the rating of how much it shows; the PoC URL is the evidence. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = POC_LINE.exec(line);
    if (!match) continue;

    const tags = match[1].slice(1, -1).split("][");
    const kind = KINDS[tags[0]];
    if (!kind) continue;
    const method = tags.find((t) => METHOD.test(t)) ?? "GET";
    const detail = tags.slice(1).filter((t) => !METHOD.test(t)).join(" ");
    const poc = match[2];
    const parameter = payloadParameter(poc);
    const place = parameter ? `${withoutQuery(poc)}?${parameter}` : withoutQuery(poc);

    findings.push({
      type: "potential_vulnerability",
      severity: kind.severity,
      title: `${kind.label === "pattern match" ? "dalfox pattern match" : `XSS (${kind.label})`}${parameter ? ` in ${parameter}` : ""} at ${withoutQuery(poc)}`,
      description: `dalfox reported a ${kind.label} on ${method} ${withoutQuery(poc)}${detail ? ` (${detail})` : ""}.`,
      tool: "dalfox",
      confidence: kind.confidence,
      target,
      // The place first for findingLocation.ts; the kind keeps a reflection and a verified hit on one
      // parameter apart, so the stronger one isn't merged into the weaker.
      value: `${place} (${kind.label})`,
      parameter,
      metadata: { method, detail, poc },
      evidence: line,
    });
  }

  return findings;
}
