import { extractFlagValue, firstPositionalArg, firstUrlArg, flagValueOf, hostArg, lastPositionalArg } from "./shared.js";
import { parse as parseNmap } from "./nmapParser.js";
import { parse as parseHttpx } from "./httpxParser.js";
import { parse as parseFfuf } from "./ffufParser.js";
import { parse as parseKatana } from "./katanaParser.js";
import { parse as parseNuclei } from "./nucleiParser.js";
import { parse as parseSubfinder } from "./subfinderParser.js";
import { parse as parseDig } from "./digParser.js";
import { parse as parseWhois } from "./whoisParser.js";
import { parse as parseNikto } from "./niktoParser.js";
import { parse as parseSqlmap } from "./sqlmapParser.js";
import { parse as parseDalfox } from "./dalfoxParser.js";
import { parse as parseWpscan } from "./wpscanParser.js";
import { parse as parseNaabu } from "./naabuParser.js";
import { parse as parseDnsx } from "./dnsxParser.js";
import { parse as parseGau } from "./gauParser.js";
import { parse as parseWaybackurls } from "./waybackurlsParser.js";
import { parse as parseWhatweb } from "./whatwebParser.js";
import { parse as parseWafw00f } from "./wafw00fParser.js";
import { parse as parseFeroxbuster } from "./feroxbusterParser.js";
import { parse as parseGobuster } from "./gobusterParser.js";
import { parse as parseArjun } from "./arjunParser.js";
import { parse as parseSslscan } from "./sslscanParser.js";
import type { ParsedFinding } from "../types/finding.js";

/** `args` is the invocation, for the few parsers whose output depends on a flag (arjun's method). */
type ParserFn = (stdout: string, target: string, args: string[]) => ParsedFinding[];

/** Registry of parsers keyed by the tool's name on the tool server (ExecutionRecord.mcp.toolName), each paired
 * with how to extract that tool's scan target from its invocation arguments - target isn't always
 * the last CLI arg (e.g. `ffuf -u https://x.com/FUZZ -w wordlist.txt` has the wordlist last). */
const PARSERS: Record<string, { parse: ParserFn; target: (args: string[]) => string | undefined }> = {
  nmap: { parse: parseNmap, target: lastPositionalArg },
  httpx: { parse: parseHttpx, target: (args) => extractFlagValue(args, "-u") ?? lastPositionalArg(args) },
  ffuf: { parse: parseFfuf, target: (args) => extractFlagValue(args, "-u") },
  katana: { parse: parseKatana, target: (args) => extractFlagValue(args, "-u") ?? lastPositionalArg(args) },
  nuclei: { parse: parseNuclei, target: (args) => extractFlagValue(args, "-u") },
  subfinder: { parse: parseSubfinder, target: (args) => extractFlagValue(args, "-d") ?? lastPositionalArg(args) },
  // dig/whois name the target first and put other positionals after it (`dig example.com A` - the
  // last positional is the query type, not the target), so the *first* non-flag arg is the target.
  dig: { parse: parseDig, target: firstPositionalArg },
  whois: { parse: parseWhois, target: firstPositionalArg },
  // The rest run only on an MCP tool server (mcp-servers/tools/tools_server/catalog.py); an MCP run
  // parses under its plain tool name (findingsManager.ts#ingestExecution).
  nikto: { parse: parseNikto, target: (args) => flagValueOf(args, "-h", "-host", "-url") ?? firstUrlArg(args) },
  sqlmap: { parse: parseSqlmap, target: (args) => flagValueOf(args, "-u", "--url") ?? firstUrlArg(args) },
  dalfox: { parse: parseDalfox, target: firstUrlArg },
  wpscan: { parse: parseWpscan, target: (args) => flagValueOf(args, "--url", "-u") ?? firstUrlArg(args) },
  naabu: { parse: parseNaabu, target: (args) => flagValueOf(args, "-host") ?? hostArg(args) },
  dnsx: { parse: parseDnsx, target: (args) => flagValueOf(args, "-d", "-domain") ?? hostArg(args) },
  gau: { parse: parseGau, target: hostArg },
  waybackurls: { parse: parseWaybackurls, target: hostArg },
  whatweb: { parse: parseWhatweb, target: (args) => firstUrlArg(args) ?? lastPositionalArg(args) },
  wafw00f: { parse: parseWafw00f, target: (args) => firstUrlArg(args) ?? lastPositionalArg(args) },
  feroxbuster: { parse: parseFeroxbuster, target: (args) => flagValueOf(args, "-u", "--url") },
  gobuster: { parse: parseGobuster, target: (args) => flagValueOf(args, "-u", "--url") },
  arjun: {
    parse: (stdout, target, args) => parseArjun(stdout, target, flagValueOf(args, "-m")?.toUpperCase() ?? "GET"),
    target: (args) => flagValueOf(args, "-u") ?? firstUrlArg(args),
  },
  // sslscan's third parameter is the clock for its expiry check, not the arguments.
  sslscan: { parse: (stdout, target) => parseSslscan(stdout, target), target: lastPositionalArg },
};

/** Terminal control sequences, plus the carriage returns that go with them - ffuf wraps every result
 * line in them even when it isn't writing to a terminal, which otherwise ends up inside finding values. */
const TERMINAL_CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|\r/g;

/** Parses a completed execution's stdout into findings for the given tool, or `[]` if there's no
 * parser registered for it, no arguments-derivable target, or the parser itself throws. */
export function parseExecutionOutput(toolId: string, args: string[], stdout: string): ParsedFinding[] {
  const entry = PARSERS[toolId];
  if (!entry) return [];

  const target = entry.target(args);
  if (!target) return [];

  try {
    return entry.parse(stdout.replace(TERMINAL_CONTROL, ""), target, args);
  } catch (err) {
    console.error(`[parsers] parser for "${toolId}" threw:`, err);
    return [];
  }
}
