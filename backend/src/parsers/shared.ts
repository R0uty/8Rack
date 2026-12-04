import type { ParsedFinding } from "../types/finding.js";

/** Target-extraction helpers shared by every parser - findingsManager calls the right one per tool
 * before invoking that tool's parser, since target isn't always the last CLI arg (e.g.
 * `ffuf -u https://x.com/FUZZ -w wordlist.txt` has the wordlist last, not the target). */

/** Returns the value immediately following `flag` in `args`, e.g. extractFlagValue(["-u", "https://x.com"], "-u"). */
export function extractFlagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1 || index === args.length - 1) return undefined;
  return args[index + 1];
}

/** Returns the last argument that doesn't look like a flag or a flag's value-in-waiting - the
 * conventional trailing positional target for tools like `nmap <target>`. */
export function lastPositionalArg(args: string[]): string | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    if (!args[i].startsWith("-")) return args[i];
  }
  return undefined;
}

/** Returns the first argument that doesn't look like a flag or a flag's value-in-waiting - the
 * conventional leading positional target for tools that name the target first and put further
 * positionals after it, e.g. `dig example.com A` (last positional is the query type, not the target)
 * and `whois example.com`. */
export function firstPositionalArg(args: string[]): string | undefined {
  return args.find((a) => !a.startsWith("-"));
}

/** httpx/katana in `-silent` mode (their only default argument) both just print one live URL per
 * line - identical shape, so both parsers share this instead of duplicating the same loop. */
export function parseBareUrlList(stdout: string, tool: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line || !/^https?:\/\//i.test(line)) continue;
    findings.push({
      type: "endpoint",
      severity: "info",
      title: `Live host: ${line}`,
      description: `${tool} detected a live HTTP(S) endpoint`,
      tool,
      confidence: 0.85,
      target: line,
      value: line,
      evidence: line,
    });
  }
  return findings;
}

/** The value of the first of `flags` in `args`, as `-u x` or `--url=x`. */
export function flagValueOf(args: string[], ...flags: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    for (const flag of flags) {
      if (args[i] === flag && i + 1 < args.length) return args[i + 1];
      if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
    }
  }
  return undefined;
}

/** The first argument that is an http(s) URL - for tools that take the URL positionally after a
 * subcommand (`dalfox url https://...`) or anywhere among their flags. */
export function firstUrlArg(args: string[]): string | undefined {
  return args.find((a) => /^https?:\/\//i.test(a));
}

/** A URL without its query string or fragment. */
export function withoutQuery(url: string): string {
  return url.split(/[?#]/)[0];
}

/** Paths worth a closer look than an ordinary directory: source control, env files, backups, dumps. */
export const INTERESTING_PATH = /\.(git|env|bak|old|sql|zip|config)$|backup|\.git\//i;

/** "Apache/2.4.41 (Ubuntu)" -> "Apache 2.4.41", "nginx" -> "nginx". A technology finding's title is the
 * keyword the CVE lookup searches for (findingsManager.ts#lookupCvesForFinding), so it's product and
 * version only. */
export function technologyName(raw: string): string {
  const first = raw.trim().split(/\s+/)[0] ?? "";
  return first.replace("/", " ").trim();
}

/** The last argument shaped like a host name (or a URL's host) - for tools whose flags take values, so
 * the last positional may be a thread count rather than the target (`gau example.com --threads 5`). */
export function hostArg(args: string[]): string | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    const host = args[i].replace(/^https?:\/\//i, "").split(/[/:?#]/)[0];
    if (!args[i].startsWith("-") && /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.[a-z]{2,}$/i.test(host)) return host;
  }
  return undefined;
}
