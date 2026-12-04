import type { ParsedFinding } from "../types/finding.js";

const BEHIND = /The site (\S+) is behind (.+?) WAF\.?\s*$/;
const GENERIC = /The site (\S+) seems to be behind a WAF/;

/** wafw00f's result lines. A named WAF becomes a technology (agents should know their payloads meet a
 * filter); the generic "seems to be behind a WAF" result information. "No WAF detected" records
 * nothing - wafw00f can miss one. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const named = BEHIND.exec(line);
    if (named) {
      const [, site, waf] = named;
      const product = waf.replace(/\s*\([^)]*\)\s*$/, "").trim();
      findings.push({
        type: "technology",
        severity: "info",
        title: product,
        description: `wafw00f: ${site} is behind the ${waf} WAF`,
        tool: "wafw00f",
        confidence: 0.8,
        target: site || target,
        value: `WAF ${waf}`,
        tags: ["waf"],
        evidence: line,
      });
      continue;
    }
    const generic = GENERIC.exec(line);
    if (generic) {
      findings.push({
        type: "information",
        severity: "info",
        title: "A WAF or similar filter seems to be in place",
        description: `wafw00f's generic detection says ${generic[1]} seems to be behind a WAF, without naming it`,
        tool: "wafw00f",
        confidence: 0.5,
        target: generic[1] || target,
        value: "WAF (unnamed)",
        tags: ["waf"],
        evidence: line,
      });
    }
  }
  return findings;
}
