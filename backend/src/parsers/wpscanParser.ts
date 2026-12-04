import type { ParsedFinding } from "../types/finding.js";

interface WpVulnerability {
  title?: string;
  fixed_in?: string | null;
  references?: Record<string, unknown>;
}
interface WpComponent {
  slug?: string;
  version?: { number?: string } | null;
  vulnerabilities?: WpVulnerability[];
}
interface WpInteresting {
  url?: string;
  to_s?: string;
  type?: string;
  interesting_entries?: string[];
}
interface WpScanOutput {
  target_url?: string;
  version?: { number?: string; status?: string; vulnerabilities?: WpVulnerability[] } | null;
  main_theme?: WpComponent | null;
  plugins?: Record<string, WpComponent>;
  interesting_findings?: WpInteresting[];
}

/** wpscan "interesting finding" types that are an exposed file, not a fact about the site. */
const EXPOSED_FILE_TYPES = new Set([
  "config_backup",
  "db_export",
  "backup_db",
  "debug_log",
  "upload_sql_dump",
  "duplicator_installer_log",
  "tmm_db_migrate",
]);

/** wpscan's `--format json` output (the MCP catalog's default arguments): WordPress, theme and plugin
 * versions become technologies; each known vulnerability wpscan lists for them a medium potential
 * vulnerability (its list is matched on version, not tested - and only filled in with an API token);
 * exposed backups and logs an interesting file; anything else it noticed (XML-RPC, readme, WP-Cron)
 * information. Output that isn't JSON (a scan that aborted) yields nothing. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const start = stdout.indexOf("{");
  if (start === -1) return [];
  let data: WpScanOutput;
  try {
    data = JSON.parse(stdout.slice(start)) as WpScanOutput;
  } catch {
    return [];
  }

  const site = data.target_url ?? target;
  const findings: ParsedFinding[] = [];

  const component = (kind: string, name: string, version: string | undefined, vulns: WpVulnerability[] = []) => {
    const title = version ? `${name} ${version}` : name;
    findings.push({
      type: "technology",
      severity: "info",
      title,
      description: `wpscan identified ${kind} ${title} on ${site}`,
      tool: "wpscan",
      confidence: version ? 0.8 : 0.6,
      target: site,
      value: title,
      metadata: { kind },
      evidence: `${kind}: ${title}`,
    });
    for (const v of vulns) {
      if (!v.title) continue;
      findings.push({
        type: "potential_vulnerability",
        severity: "medium",
        title: v.title,
        description: `wpscan's vulnerability database lists this for ${kind} ${title}` + (v.fixed_in ? `; fixed in ${v.fixed_in}.` : "."),
        tool: "wpscan",
        confidence: 0.6,
        target: site,
        value: v.title,
        metadata: { component: title, fixedIn: v.fixed_in ?? undefined, references: v.references },
        evidence: `${title}: ${v.title}`,
      });
    }
  };

  if (data.version?.number) component("WordPress", "WordPress", data.version.number, data.version.vulnerabilities);
  if (data.main_theme?.slug)
    component("theme", data.main_theme.slug, data.main_theme.version?.number, data.main_theme.vulnerabilities);
  for (const [slug, plugin] of Object.entries(data.plugins ?? {})) {
    component("plugin", plugin.slug ?? slug, plugin.version?.number, plugin.vulnerabilities);
  }

  for (const item of data.interesting_findings ?? []) {
    if (!item.to_s) continue;
    const exposed = item.type !== undefined && EXPOSED_FILE_TYPES.has(item.type) && item.url;
    const entries = item.interesting_entries?.length ? ` (${item.interesting_entries.join("; ")})` : "";
    findings.push({
      type: exposed ? "interesting_file" : "information",
      severity: exposed ? "medium" : "info",
      title: item.to_s,
      description: `wpscan: ${item.to_s}${entries}`,
      tool: "wpscan",
      confidence: 0.7,
      target: site,
      value: exposed ? item.url! : item.to_s,
      metadata: { wpscanType: item.type, url: item.url },
      evidence: `${item.to_s}${entries}`,
    });
  }

  return findings;
}
