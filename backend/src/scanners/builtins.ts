import type { ScanProfile } from "../types/scanner.js";

/**
 * The built-in scan profile roster. Each step's `toolId` is a tool's name on the tool server
 * (`mcp-servers/tools`, e.g. "nmap"); scanRunner resolves it to the enabled `<server>.<tool>`.
 * "{target}" is substituted with the run's target verbatim (no per-tool normalization between
 * hostname/URL/IP forms). The tool server adds no default flags for these tools, so steps carry
 * "-silent" themselves where the parsers expect it (httpx/katana/nuclei/subfinder).
 */
export const builtinScanProfiles: ScanProfile[] = ([
  {
    id: "quick-recon",
    name: "Quick Recon",
    description: "Fast first-pass reconnaissance: DNS records, WHOIS registration, and an HTTP probe.",
    icon: "🧭",
    steps: [
      { toolId: "dig", arguments: ["{target}"] },
      { toolId: "whois", arguments: ["{target}"] },
      { toolId: "httpx", arguments: ["-silent", "-u", "{target}"] },
    ],
  },
  {
    id: "subdomain-discovery",
    name: "Subdomain Discovery",
    description: "Passive subdomain enumeration followed by a liveness probe of the target.",
    icon: "🌱",
    steps: [
      { toolId: "subfinder", arguments: ["-silent", "-d", "{target}"] },
      { toolId: "httpx", arguments: ["-silent", "-u", "{target}"] },
    ],
  },
  {
    id: "web-app-scan",
    name: "Web App Scan",
    description: "Probe, crawl, and run template-based vulnerability checks against a web target.",
    icon: "🕸️",
    steps: [
      { toolId: "httpx", arguments: ["-silent", "-u", "{target}"] },
      { toolId: "katana", arguments: ["-silent", "-u", "{target}"] },
      { toolId: "nuclei", arguments: ["-silent", "-u", "{target}"] },
    ],
  },
  {
    id: "full-port-scan",
    name: "Full Port Scan",
    description: "Service/version detection across every port, then an HTTP probe of what's found.",
    icon: "🛰️",
    steps: [
      { toolId: "nmap", arguments: ["-sV", "-p-", "-T4", "{target}"] },
      { toolId: "httpx", arguments: ["-silent", "-u", "{target}"] },
    ],
  },
] satisfies ScanProfile[]).map((profile) => ({ ...profile, builtin: true }));
