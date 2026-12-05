/**
 * What 8Rack believes about each tool on the tool server, by the tool's name there (`nmap` for
 * `tools.nmap`). One record per tool in `mcp-servers/tools/tools_server/catalog.py` - a test checks the
 * two agree. Every name-based decision reads from here (docs/adr/001-tool-profiles.md): approval
 * default, scope checking, stdin, reusing earlier runs, the setup checklist. 8Rack's own list on
 * purpose: a server reports names, never how strictly its tools should be checked.
 */

export interface ToolProfile {
  /** Waits for a human until someone turns its approval switch off (Tools -> MCP servers). False only
   * for passive lookups and read-only workspace tools. */
  approvalByDefault: boolean;
  /** "workspace": only touches the tool server's own workspace, so there's no target to scope-check.
   * "network": reaches targets - the full scope check. */
  kind: "network" | "workspace";
  /** Its arguments are mostly hosts: every host-shaped argument must be in scope, even when a human
   * approves it (scopeMatcher.ts#extractHostArguments). Tools that run without approval get this anyway. */
  hostArguments?: boolean;
  /** Takes content on stdin (write_file's second argument). */
  stdin?: boolean;
  /** An identical earlier run in the mission can stand in for a new one: its output doesn't depend on
   * changing state and it doesn't change the target (orchestrator/loopGuards.ts#findReusableRun). */
  reusableRuns?: boolean;
  /** A repeated read-only fetch in one task gets the earlier output (orchestrator/loopGuards.ts#findSameTaskFetch). */
  sameTaskFetch?: boolean;
  /** The Factory Director's seeded objectives tell agents to use it (setupCheck.ts). */
  directorUses?: boolean;
  /** How to install it on a Kali scanning host, when that isn't `sudo apt install <name>`. */
  install?: string;
}

/** For a tool with no profile: asks first, full scope check, never reused. */
export const DEFAULT_TOOL_PROFILE: ToolProfile = Object.freeze({ approvalByDefault: true, kind: "network" });

const scanner = (extra: Partial<ToolProfile> = {}): ToolProfile => ({ approvalByDefault: true, kind: "network", ...extra });
const passive = (extra: Partial<ToolProfile> = {}): ToolProfile => ({ approvalByDefault: false, kind: "network", ...extra });
const workspace = (extra: Partial<ToolProfile> = {}): ToolProfile => ({ approvalByDefault: false, kind: "workspace", ...extra });

export const TOOL_PROFILES: Readonly<Record<string, ToolProfile>> = Object.freeze({
  // Active scanners: ask first. Their runs can be reused - same scan, same output.
  nmap: scanner({ reusableRuns: true, directorUses: true }),
  naabu: scanner({ reusableRuns: true }),
  nuclei: scanner({ reusableRuns: true }),
  ffuf: scanner({ reusableRuns: true }),
  feroxbuster: scanner({ reusableRuns: true }),
  gobuster: scanner({ reusableRuns: true }),
  katana: scanner({ reusableRuns: true }),
  nikto: scanner({ reusableRuns: true }),
  wpscan: scanner({ reusableRuns: true }),
  arjun: scanner({ reusableRuns: true }),
  // Send attack payloads that can change the target (a stored payload, a write through an injection),
  // so a new request is never answered from an old run.
  sqlmap: scanner(),
  dalfox: scanner(),
  curl: scanner({ hostArguments: true, sameTaskFetch: true }),

  // Passive lookups and one-request probes: run without asking unless the switch is turned on.
  dig: passive({ hostArguments: true, reusableRuns: true, install: "sudo apt install dnsutils" }),
  nslookup: passive({ hostArguments: true, reusableRuns: true, install: "sudo apt install dnsutils" }),
  whois: passive({ hostArguments: true, reusableRuns: true }),
  subfinder: passive({ reusableRuns: true }),
  dnsx: passive({ reusableRuns: true }),
  gau: passive({ reusableRuns: true, install: "sudo apt install getallurls && sudo ln -s /usr/bin/getallurls /usr/local/bin/gau" }),
  waybackurls: passive({ reusableRuns: true, install: "go install github.com/tomnomnom/waybackurls@latest   # with ~/go/bin on PATH" }),
  httpx: passive({
    reusableRuns: true,
    install: "sudo apt install httpx-toolkit && sudo ln -s /usr/bin/httpx-toolkit /usr/local/bin/httpx",
  }),
  whatweb: passive({ reusableRuns: true }),
  wafw00f: passive({ reusableRuns: true }),
  sslscan: passive({ reusableRuns: true }),
  // Not reusable across tasks: a page can change between runs.
  http_request: passive({ hostArguments: true, sameTaskFetch: true, directorUses: true, install: "sudo apt install curl" }),

  // The tool server's workspace. No scope check; write_file changes state, so it asks first.
  read_file: workspace(),
  list_directory: workspace(),
  search_files: workspace(),
  grep: workspace(),
  write_file: workspace({ approvalByDefault: true, stdin: true }),
});

export function toolProfile(nameOnServer: string): ToolProfile {
  return Object.hasOwn(TOOL_PROFILES, nameOnServer) ? TOOL_PROFILES[nameOnServer] : DEFAULT_TOOL_PROFILE;
}

/** The names of every profiled tool the predicate holds for. */
export function toolNamesWhere(predicate: (profile: ToolProfile) => boolean): ReadonlySet<string> {
  return new Set(Object.entries(TOOL_PROFILES).filter(([, p]) => predicate(p)).map(([name]) => name));
}
