import { technologyName } from "./shared.js";
import type { ParsedFinding } from "../types/finding.js";

const RESULT_LINE = /^(https?:\/\/\S+)\s+\[(\d{3})[^\]]*\]\s*(.*)$/;

/** whatweb plugins that report a fact about the page (its title, IP, headers, fields), not a
 * technology it runs on. */
const NOT_TECHNOLOGY = new Set([
  "Country",
  "IP",
  "Title",
  "Email",
  "UncommonHeaders",
  "RedirectLocation",
  "Script",
  "HTML5",
  "Meta-Author",
  "Meta-Refresh-Redirect",
  "Frame",
  "PasswordField",
  "Cookies",
  "HttpOnly",
  "Strict-Transport-Security",
  "X-Frame-Options",
  "X-XSS-Protection",
  "X-UA-Compatible",
  "Content-Security-Policy",
  "Access-Control-Allow-Methods",
  "Allow",
  "Object",
  "Open-Graph-Protocol",
  "Via-Proxy",
  "probably",
]);

/** Splits "A[x], B[y, z], C" at the commas outside brackets. */
function splitPlugins(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "[") depth++;
    if (ch === "]") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** whatweb's default one-line-per-URL output (`--color=never`): "URL [200 OK] Apache[2.4.41],
 * HTTPServer[Ubuntu Linux][Apache/2.4.41 (Ubuntu)], ...". Each plugin naming software becomes a
 * technology, titled product and version for the CVE lookup. Page facts (title, IP, country, headers)
 * are skipped. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  const seen = new Set<string>();

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = RESULT_LINE.exec(line);
    if (!match) continue;
    const [, url, , pluginText] = match;

    for (const plugin of splitPlugins(pluginText)) {
      const name = plugin.split("[")[0].trim();
      if (!name || NOT_TECHNOLOGY.has(name)) continue;
      const values = [...plugin.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);

      let title: string;
      if (name === "HTTPServer" || name === "X-Powered-By") {
        const product = values.find((v) => /^[\w.-]+\/[\d.]+/.test(v)) ?? values[values.length - 1];
        if (!product) continue;
        title = technologyName(product);
      } else {
        const version = values.find((v) => /^\d[\w.-]*$/.test(v));
        title = version ? `${name} ${version}` : name;
      }
      if (!title || seen.has(`${url} ${title}`)) continue;
      seen.add(`${url} ${title}`);

      findings.push({
        type: "technology",
        severity: "info",
        title,
        description: `whatweb identified ${title} on ${url}`,
        tool: "whatweb",
        confidence: 0.75,
        target: url || target,
        value: title,
        metadata: { plugin: name, values },
        evidence: plugin,
      });
    }
  }

  return findings;
}
