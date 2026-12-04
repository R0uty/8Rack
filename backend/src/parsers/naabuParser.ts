import type { ParsedFinding } from "../types/finding.js";

const HOST_PORT = /^\[?([^\s\]]+?)\]?:(\d{1,5})$/;

/** naabu `-silent` (the MCP catalog's default argument): one "host:port" per open port. The same
 * port finding nmap records (type, target, value "80/tcp"), so a port both find is one finding. naabu
 * scans TCP and doesn't name services. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const match = HOST_PORT.exec(line);
    if (!match) continue;
    const [, host, port] = match;
    if (Number(port) < 1 || Number(port) > 65535) continue;
    findings.push({
      type: "port",
      severity: "info",
      title: `Port ${port}/tcp open`,
      description: `naabu found port ${port}/tcp open on ${host}`,
      tool: "naabu",
      confidence: 0.85,
      target: host || target,
      value: `${port}/tcp`,
      metadata: { port: Number(port), protocol: "tcp" },
      evidence: line,
    });
  }
  return findings;
}
