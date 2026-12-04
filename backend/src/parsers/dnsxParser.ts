import type { ParsedFinding } from "../types/finding.js";

const HOST = /^([a-z0-9_]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9])?)+)\.?((?:\s+\[[^\]]*\])*)$/i;

/** dnsx `-silent` (the MCP catalog's default argument) prints one resolved name per line; with `-resp`
 * each line also carries the answer, as "name [A] [1.2.3.4]" (newer) or "name [1.2.3.4]". One finding
 * per name, its answers gathered in metadata. A name under the scanned domain is a subdomain, the
 * domain itself a domain. Records dnsx printed are the ones that resolved. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const parent = target.toLowerCase().replace(/\.$/, "");
  const byName = new Map<string, { records: { type?: string; value: string }[]; lines: string[] }>();

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = HOST.exec(line);
    if (!match) continue;
    const name = match[1].toLowerCase();
    const brackets = [...(match[5] ?? "").matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
    const entry = byName.get(name) ?? { records: [], lines: [] };
    entry.lines.push(line);
    if (brackets.length === 2 && /^[A-Z]+$/.test(brackets[0])) entry.records.push({ type: brackets[0], value: brackets[1] });
    else for (const b of brackets) entry.records.push({ value: b });
    byName.set(name, entry);
  }

  return [...byName.entries()].map(([name, { records, lines }]) => {
    const isSubdomain = name !== parent && name.endsWith(`.${parent}`);
    const answers = records.map((r) => (r.type ? `${r.type} ${r.value}` : r.value));
    return {
      type: isSubdomain ? "subdomain" : "domain",
      severity: "info",
      title: `${isSubdomain ? "Subdomain" : "Domain"} resolves: ${name}`,
      description: `dnsx resolved ${name}${answers.length ? ` (${answers.join(", ")})` : ""}`,
      tool: "dnsx",
      confidence: 0.85,
      target: name,
      value: name,
      metadata: { parentDomain: parent, records },
      evidence: lines.join("\n"),
    } satisfies ParsedFinding;
  });
}
