import { withoutQuery } from "./shared.js";
import type { ParsedFinding } from "../types/finding.js";

/** Images, fonts, stylesheets and media: archives are full of them and none is attack surface. */
const STATIC_FILE = /\.(png|jpe?g|gif|svg|ico|webp|bmp|css|woff2?|ttf|eot|otf|mp[34]|webm|avi|mov)$/i;
/** gau on a large site prints hundreds of thousands of URLs; past this many the rest stay in the run's
 * output rather than flooding the findings list. */
export const MAX_ARCHIVED_FINDINGS = 300;

/** gau and waybackurls print one URL per line from web archives. They say what *was* there, not what
 * is: each becomes an info endpoint at low confidence, tagged "archived" and titled "Archived URL" so no
 * one reads it as live. URLs that differ only in parameter values are one finding; static files are
 * skipped. */
export function parseArchivedUrls(stdout: string, tool: string, target: string): ParsedFinding[] {
  const seen = new Set<string>();
  const findings: ParsedFinding[] = [];

  for (const raw of stdout.split("\n")) {
    if (findings.length >= MAX_ARCHIVED_FINDINGS) break;
    const line = raw.trim();
    if (!/^https?:\/\/\S+$/i.test(line)) continue;
    let url: URL;
    try {
      url = new URL(line);
    } catch {
      continue;
    }
    if (STATIC_FILE.test(url.pathname)) continue;

    const params = [...new Set(url.searchParams.keys())].sort();
    const base = withoutQuery(line);
    const key = `${base.toLowerCase()}?${params.join("&")}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const value = params.length ? `${base}?${params.map((p) => `${p}=`).join("&")}` : base;
    findings.push({
      type: "endpoint",
      severity: "info",
      title: `Archived URL: ${value}`,
      description: `${tool} found ${value} in web archives for ${target}. Archived, not checked live.`,
      tool,
      confidence: 0.4,
      target,
      value,
      tags: ["archived"],
      metadata: { archived: true, params, example: line },
      evidence: line,
    });
  }

  return findings;
}
