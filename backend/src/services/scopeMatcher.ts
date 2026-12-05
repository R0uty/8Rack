/**
 * Best-effort mission-scope checking (see Mission.scope/outOfScope in types/mission.ts). There is
 * no structured "target" concept anywhere in the Tool Execution Framework - a tool request is just
 * an opaque `string[]` argv, so a domain/IP/URL embedded in `bash -c "curl https://x"` is
 * indistinguishable from any other token without heuristics. This module extracts target-looking
 * substrings via regex and matches them against scope entries; when it can't find anything
 * target-shaped in the arguments at all, callers should treat that as "unknown" (warn, don't
 * block) rather than silently allowing or wrongly rejecting - see toolManager.ts#requestExecution.
 */

import { isIPv6 } from "node:net";

const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
/** Candidate runs of hex-digits-and-colons - validated with `node:net`'s `isIPv6` rather than a
 * hand-rolled regex, since a regex precise enough to reject every invalid shape (too many/few
 * groups, more than one "::", etc.) without also rejecting valid compressed forms is genuinely
 * hard to get right; over-matching here is harmless because isIPv6 is the real gate. */
/** Dots are allowed after the first colon so an embedded IPv4 tail ("::ffff:10.0.0.5") is captured
 * whole - stopping at the dot gave "::ffff:10", itself a valid (and wrong) IPv6 address. */
const IPV6_CANDIDATE_RE = /(?<![\w.-])[0-9a-fA-F:]*:[0-9a-fA-F:.]*(?![\w-])/g;
/** Requires a letters-only final label, so it never overlaps with IPV4_RE's all-numeric matches -
 * still needs the COMMON_TLDS check below, since this alone also matches code identifier chains
 * (`process.stdout.write`) and dotted filenames (`config.yaml`, `app.py`). */
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}\b/gi;

/** Curated, not exhaustive - real bug-bounty targets overwhelmingly sit on one of these. Keeping
 * this a finite allowlist (rather than "any letters-only final label") is what keeps
 * DOMAIN_RE from firing on every dotted code identifier or filename in a bash/python one-liner -
 * missing an obscure TLD just degrades that target to the "unknown" (warn-only) verdict, never to
 * a silent allow, so under-covering here is the safe direction to err in. */
const COMMON_TLDS = new Set([
  "com", "net", "org", "io", "co", "gov", "edu", "mil", "info", "biz", "dev", "app", "ai", "cloud",
  "xyz", "me", "tv", "us", "uk", "ca", "de", "fr", "jp", "cn", "ru", "br", "in", "au", "nl", "se",
  "no", "fi", "dk", "es", "it", "pl", "ch", "at", "be", "nz", "za", "mx", "kr", "id", "sg", "hk",
  "tw", "ie", "pt", "gr", "cz", "ro", "hu", "il", "sa", "ae", "tr", "th", "vn", "ph", "my", "eu",
  "tech", "online", "site", "store", "blog", "cc", "name", "pro", "wiki", "network", "systems",
  "solutions", "services", "agency", "digital",
]);

function tldOf(domain: string): string {
  return domain.slice(domain.lastIndexOf(".") + 1);
}

/** The TLDs of a mission's own scope entries. Targets on those are recognized whatever they are, or
 * a scope of "corp.internal" could never be run against, and an out-of-scope "admin.acme.gg" would
 * only draw an "unknown" warning. */
export function tldsFromEntries(entries: string[]): Set<string> {
  const tlds = new Set<string>();
  for (const entry of entries) {
    for (const match of normalizeHost(entry).matchAll(DOMAIN_RE)) tlds.add(tldOf(match[0].toLowerCase()));
  }
  return tlds;
}

/** A fully-qualified "example.com." resolves the same as "example.com" - left as is, it wouldn't
 * match an out-of-scope entry for that host, and neither would the "*.example.com" suffix check. */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** Expands a valid IPv6 address to a canonical, fully-expanded, lowercase, zero-padded 8-group
 * form (e.g. "::1" and "0:0:0:0:0:0:0:1" both become "0000:0000:0000:0000:0000:0000:0000:0001"),
 * so scope-entry and extracted-target strings compare equal regardless of which compressed/cased
 * spelling each happened to use. Returns undefined for anything `isIPv6` rejects. Doesn't attempt
 * to expand an embedded IPv4 tail (e.g. "::ffff:127.0.0.1") into hex groups - that segment is left
 * as-is, which is still consistent as long as both sides go through this same function. */
function canonicalizeIPv6(addr: string): string | undefined {
  if (!isIPv6(addr)) return undefined;
  let head = addr;
  let tail = "";
  const dbl = addr.indexOf("::");
  if (dbl !== -1) {
    head = addr.slice(0, dbl);
    tail = addr.slice(dbl + 2);
  }
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array(Math.max(missing, 0)).fill("0"), ...tailParts];
  return parts.map((p) => p.padStart(4, "0").toLowerCase()).join(":");
}

/** "::ffff:10.0.0.5" (or its hex spelling "::ffff:a00:5", which is what Node's URL parser turns it
 * into) is the IPv4 address 10.0.0.5 - a tool connects to that host. Without this, an IPv4 out-of-scope
 * entry didn't catch the mapped spelling of the same address. */
export function ipv4FromMapped(addr: string): string | undefined {
  if (!isIPv6(addr)) return undefined;
  const lower = addr.toLowerCase();
  const lastColon = lower.lastIndexOf(":");
  const tail = lower.slice(lastColon + 1);
  if (tail.includes(".")) {
    // Swap the dotted tail for two zero groups so the prefix can be checked in canonical form.
    const canon = canonicalizeIPv6(`${lower.slice(0, lastColon)}:0:0`);
    return canon === "0000:0000:0000:0000:0000:ffff:0000:0000" ? tail : undefined;
  }
  const groups = canonicalizeIPv6(lower)?.split(":");
  if (!groups || groups.slice(0, 5).some((g) => g !== "0000") || groups[5] !== "ffff") return undefined;
  const hi = parseInt(groups[6], 16);
  const lo = parseInt(groups[7], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

function ipv6ToBigInt(addr: string): bigint | undefined {
  const canon = canonicalizeIPv6(addr);
  if (!canon) return undefined;
  return canon.split(":").reduce((acc, group) => (acc << 16n) | BigInt(parseInt(group, 16)), 0n);
}

/** Pulls every domain/IP/URL-hostname-looking token out of a tool's argv, deduplicated and
 * lowercased. Order isn't meaningful - this is a set of candidates to check, not a parse. Node's
 * WHATWG `URL` host parser already normalizes decimal/hex/octal IPv4 forms and IPv6 forms embedded
 * in an actual `http(s)://` URL (e.g. "http://2130706433/" -> "127.0.0.1") - those are covered for
 * free via the URL_RE branch; a bare (schemeless) alternate-form IPv4 target (as e.g. `curl
 * 2130706433` accepts) isn't extracted here at all, since a blanket "any integer could be a
 * decimal IP" heuristic would misfire on ordinary flag values (port numbers, thread counts, ...) -
 * that case falls through to the "unknown" verdict instead, see checkScope's doc comment. */
export function extractTargets(args: string[], extraTlds: ReadonlySet<string> = new Set()): string[] {
  const text = args.join(" ");
  const targets = new Set<string>();

  for (const match of text.matchAll(URL_RE)) {
    try {
      const hostname = normalizeHost(new URL(match[0]).hostname);
      targets.add(hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname);
    } catch {
      // Malformed URL-looking text - not a usable target, skip it.
    }
  }
  for (const match of text.matchAll(IPV4_RE)) targets.add(match[0]);
  for (const match of text.matchAll(IPV6_CANDIDATE_RE)) {
    // A trailing/leading single ":" is often just adjacent punctuation (e.g. "target: ::1"), not
    // part of the address, so it's tried both as captured and with one stray colon trimmed off
    // each end - a real "::" prefix/suffix survives this since only a single colon is stripped.
    const trimmed = match[0].replace(/\.+$/, ""); // a sentence-ending "::1." is still ::1
    for (const candidate of [trimmed, trimmed.replace(/^:(?!:)/, "").replace(/(?<!:):$/, "")]) {
      if (isIPv6(candidate)) {
        targets.add(candidate.toLowerCase());
        break;
      }
    }
  }
  for (const match of text.matchAll(DOMAIN_RE)) {
    const domain = match[0].toLowerCase();
    const tld = tldOf(domain);
    if (COMMON_TLDS.has(tld) || extraTlds.has(tld)) targets.add(domain);
  }
  // localhost has no TLD, so DOMAIN_RE never sees it: with `localhost` in scope, `nmap -sV localhost`
  // was refused as having no target. Only a whole argument counts, so a flag like --no-localhost-check
  // isn't one.
  for (const arg of args) if (LOCALHOST_ARG_RE.test(arg)) targets.add("localhost");

  return [...targets];
}

/** A whole argument that is localhost, optionally with a port or a path. */
const LOCALHOST_ARG_RE = /^localhost(:\d{1,5})?([/?#]\S*)?$/i;

/** A whole argument that is a host, optionally with a port or a path: "evil.gg", "localhost:3001/api",
 * "2130706433:3001", "ns.evil.gg" (after dig's "@"). */
const HOST_ARG_RE = /^([a-z0-9_.-]+)(:\d{1,5})?([/?#]\S*)?$/i;
/** Endings that are file names here, not TLDs - "hosts.txt", "results.json". Real TLDs that are also file
 * extensions (.sh, .py, .md) stay hosts: a file name that fails the check is refused, never let through. */
const FILE_EXTENSIONS = new Set(["txt", "json", "yaml", "yml", "csv", "lst", "log", "conf", "cfg", "ini", "out", "xml", "html", "htm", "nmap", "gnmap"]);

/**
 * The strict reading, for tools that reach the network and for any tool that runs without a human
 * approving it: every whole argument shaped like a host is one, whatever its TLD - "localhost", "evil.gg",
 * dig's "@ns.evil.gg", curl's bare "host:port/path" (it adds http:// itself) and a decimal IPv4 with a port
 * ("2130706433:3001", normalized the way the tool's URL parser would). extractTargets alone only trusts a
 * fixed list of TLDs, so these slipped past it as soon as one in-scope target was also on the line.
 * Option values ("--url=evil.gg") count too; options themselves, dig's "+opts", bare numbers ("1.5") and
 * file names ("hosts.txt") don't.
 */
export function extractHostArguments(args: string[]): string[] {
  const hosts = new Set<string>();
  for (const raw of args) {
    let arg = raw.trim();
    if (arg.startsWith("+")) continue;
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      if (!arg.startsWith("--") || eq === -1) continue;
      arg = arg.slice(eq + 1);
    }
    if (arg.startsWith("@")) arg = arg.slice(1);
    if (arg.includes("://")) continue; // a real URL - extractTargets parses those
    const match = arg.match(HOST_ARG_RE);
    if (!match) continue;
    const [, host, port, path] = match;
    const lower = host.toLowerCase().replace(/\.$/, "");
    if (!lower.includes(".") && lower !== "localhost" && !port) continue;
    if (/^\d+(\.\d+)?$/.test(lower) && !port) continue;
    if (!port && !path && FILE_EXTENSIONS.has(tldOf(lower))) continue;
    try {
      const hostname = normalizeHost(new URL(`http://${lower}${port ?? ""}`).hostname);
      hosts.add(hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname);
    } catch {
      // Not a parseable host after all.
    }
  }
  return [...hosts];
}

function ipToInt(ip: string): number | undefined {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return undefined;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** True if `target` matches a single scope entry - handles four entry shapes: a CIDR range
 * ("10.0.0.0/24"), a wildcard subdomain ("*.example.com"), a full URL (compared by hostname), or
 * a bare domain/IP (exact match, or - for a domain - any subdomain of it). */
function matchesEntry(target: string, entry: string): boolean {
  const host = normalizeHost(target);
  const t = ipv4FromMapped(host) ?? host;
  let e = normalizeHost(entry);
  e = ipv4FromMapped(e) ?? e;
  if (!e) return false;

  // A "domain:port"/"ipv4:port" scope entry (not IPv6 - those are colon-heavy themselves) matches
  // by host only: extractTargets never carries a port through (DOMAIN_RE/IPV4_RE stop at the
  // colon), so a target's port is unrecoverable here and an entry with one would otherwise never
  // match anything at all.
  const hostPortMatch = e.match(/^([a-z0-9.-]+):(\d{1,5})$/);
  if (hostPortMatch && !isIPv6(e)) e = hostPortMatch[1];

  const cidrMatch = e.match(/^([\d.]+)\/(\d{1,2})$/);
  if (cidrMatch) {
    const targetInt = ipToInt(t);
    const baseInt = ipToInt(cidrMatch[1]);
    const maskBits = Number(cidrMatch[2]);
    if (targetInt === undefined || baseInt === undefined || maskBits > 32) return false;
    const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
    return (targetInt & mask) === (baseInt & mask);
  }

  const cidr6Match = e.match(/^([0-9a-f:]+)\/(\d{1,3})$/);
  if (cidr6Match) {
    const targetInt = ipv6ToBigInt(t);
    const baseInt = ipv6ToBigInt(cidr6Match[1]);
    const maskBits = Number(cidr6Match[2]);
    if (targetInt === undefined || baseInt === undefined || maskBits > 128) return false;
    const full = (1n << 128n) - 1n;
    const mask = maskBits === 0 ? 0n : (full << BigInt(128 - maskBits)) & full;
    return (targetInt & mask) === (baseInt & mask);
  }

  if (isIPv6(t) && isIPv6(e)) return canonicalizeIPv6(t) === canonicalizeIPv6(e);

  if (e.startsWith("*.")) {
    const suffix = e.slice(1); // ".example.com"
    return t === e.slice(2) || t.endsWith(suffix);
  }

  if (e.startsWith("http://") || e.startsWith("https://")) {
    try {
      const hostname = new URL(e).hostname.toLowerCase();
      return (hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname) === t;
    } catch {
      return false;
    }
  }

  if (t === e) return true;
  return t.endsWith(`.${e}`);
}

export function isInScope(target: string, scope: string[]): boolean {
  return scope.some((entry) => matchesEntry(target, entry));
}

/** True if `target` is excluded by `outOfScope`, or falls outside a non-empty `scope` allowlist.
 * Both undefined/empty means no restriction is configured for this mission - never out of scope. */
export function isTargetOutOfScope(
  scope: string[] | undefined,
  outOfScope: string[] | undefined,
  target: string,
): boolean {
  if (outOfScope?.length && isInScope(target, outOfScope)) return true;
  if (scope?.length && !isInScope(target, scope)) return true;
  return false;
}

export type ScopeVerdict =
  | { verdict: "no_restriction" }
  | { verdict: "unknown" }
  | { verdict: "in_scope"; targets: string[] }
  | { verdict: "out_of_scope"; offending: string[] };

/** The general-purpose check for a freeform argv - see the module doc comment for why "unknown"
 * (nothing target-shaped found) is its own verdict rather than folded into either allow or deny. */
export function checkScope(
  scope: string[] | undefined,
  outOfScope: string[] | undefined,
  args: string[],
  options: { hostArguments?: boolean } = {},
): ScopeVerdict {
  if (!scope?.length && !outOfScope?.length) return { verdict: "no_restriction" };

  const found = extractTargets(args, tldsFromEntries([...(scope ?? []), ...(outOfScope ?? [])]));
  const targets = options.hostArguments ? [...new Set([...found, ...extractHostArguments(args)])] : found;
  if (targets.length === 0) return { verdict: "unknown" };

  // An out-of-scope entry with a port or path excludes only that port or path (below), not its host.
  const hostOnlyOut = outOfScope?.filter((entry) => {
    const parsed = parseScopeEntry(entry);
    return parsed.port === undefined && parsed.path === undefined;
  });
  const offending = targets.filter((t) => isTargetOutOfScope(scope, hostOnlyOut, t));
  if (offending.length > 0) return { verdict: "out_of_scope", offending };
  const portOrPath = portAndPathOffences(scope ?? [], outOfScope ?? [], args, targets);
  if (portOrPath.length > 0) return { verdict: "out_of_scope", offending: portOrPath };
  return { verdict: "in_scope", targets };
}

/** A scope entry's port and path, when it names them: "10.10.11.5:80", "https://app.example.com:8443/shop".
 * A URL's scheme alone doesn't restrict the port, and its root path doesn't restrict the path - only
 * what is written explicitly does. `host` is what matchesEntry compares (the entry itself for a URL). */
interface ScopeEntryParts {
  host: string;
  port?: number;
  path?: string;
}

function parseScopeEntry(entry: string): ScopeEntryParts {
  const e = normalizeHost(entry);
  if (e.startsWith("http://") || e.startsWith("https://")) {
    try {
      const url = new URL(e);
      const path = url.pathname.replace(/\/+$/, "");
      return { host: e, port: url.port ? Number(url.port) : undefined, path: path ? path : undefined };
    } catch {
      return { host: e };
    }
  }
  const hostPort = e.match(/^([a-z0-9.*-]+):(\d{1,5})$/);
  if (hostPort && !isIPv6(e)) return { host: hostPort[1], port: Number(hostPort[2]) };
  return { host: e };
}

/** One place a request reaches on a host: a port (or "any" for a scan that names none), and a path
 * when it's a URL. */
interface Contact {
  port: number | "any";
  path?: string;
}

/** Port flags of the scanners that take a list (nmap, naabu, masscan). */
const PORT_FLAGS = new Set(["-p", "--ports", "-port", "--port"]);
const PORT_SPEC_RE = /^(?:[TUS]:)?\d{1,5}(?:-\d{1,5})?(?:,(?:[TUS]:)?\d{1,5}(?:-\d{1,5})?)*$/i;

/** The ports a request names with a port flag, or "any" when it names none, scans all of them (-p-),
 * or picks them itself (--top-ports). */
function namedPorts(args: string[]): number[] | "any" {
  const ports: number[] = [];
  let unbounded = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-p-" || /^--top-ports/.test(arg)) {
      unbounded = true;
      continue;
    }
    let spec: string | undefined;
    const eq = arg.match(/^(--?[a-z]+)=(.+)$/i);
    if (eq && PORT_FLAGS.has(eq[1])) spec = eq[2];
    else if (PORT_FLAGS.has(arg)) spec = args[i + 1];
    else if (/^-p\d/.test(arg)) spec = arg.slice(2);
    if (spec === undefined) continue;
    if (spec === "-") {
      unbounded = true;
      continue;
    }
    if (!PORT_SPEC_RE.test(spec)) continue;
    for (const part of spec.split(",")) {
      const [lo, hi] = part.replace(/^[TUS]:/i, "").split("-").map(Number);
      const top = hi ?? lo;
      // A wide range can only fit an entry list that covers it; past 1024 ports, treat it as "any".
      if (top - lo > 1024) {
        unbounded = true;
        continue;
      }
      for (let p = lo; p <= top; p++) ports.push(p);
    }
  }
  return unbounded || ports.length === 0 ? "any" : ports;
}

/** Everywhere this request reaches `host`: each URL on it, each host:port argument, and - when the host
 * also appears as a bare name - the ports named with a port flag. */
function contactsFor(host: string, args: string[], extraTlds: ReadonlySet<string>): Contact[] {
  const contacts: Contact[] = [];
  const rest: string[] = [];
  for (const arg of args) {
    let remaining = arg;
    for (const match of arg.matchAll(URL_RE)) {
      try {
        const url = new URL(match[0]);
        const urlHost = normalizeHost(url.hostname);
        if (urlHost === host) {
          const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
          contacts.push({ port, path: url.pathname || "/" });
        }
        remaining = remaining.replace(match[0], " ");
      } catch {
        // Not a usable URL - left for the bare-name reading below.
      }
    }
    const hostPort = remaining.match(/^([a-z0-9.-]+):(\d{1,5})(?:[/?#]\S*)?$/i);
    if (hostPort && normalizeHost(hostPort[1]) === host) {
      contacts.push({ port: Number(hostPort[2]) });
      continue;
    }
    rest.push(remaining);
  }
  const bare = extractTargets(rest, extraTlds).includes(host) || extractHostArguments(rest).map(normalizeHost).includes(host);
  if (bare) {
    const ports = namedPorts(args);
    if (ports === "any") contacts.push({ port: "any" });
    else for (const port of ports) contacts.push({ port });
  }
  return contacts;
}

/** True if `path` is `prefix` or below it, segment by segment ("/shop" covers "/shop/item", not "/shopping"). */
function pathWithin(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

/**
 * The port and path half of the scope check, for hosts that passed the host check. A host is restricted
 * when every scope entry naming it carries a port or a path; then each place the request reaches on it
 * must fit one of those entries. A scan that names no port reaches the scanner's defaults, so it fits
 * only an entry without a port. An out-of-scope entry with a port or path excludes just that, and a scan
 * that names no port may reach an excluded one.
 */
function portAndPathOffences(scope: string[], outOfScope: string[], args: string[], targets: string[]): string[] {
  const extraTlds = tldsFromEntries([...scope, ...outOfScope]);
  const scopeParts = scope.map(parseScopeEntry);
  const outParts = outOfScope.map(parseScopeEntry).filter((e) => e.port !== undefined || e.path !== undefined);
  const offences: string[] = [];
  for (const target of targets) {
    const host = normalizeHost(target);
    const entries = scopeParts.filter((e) => matchesEntry(host, e.host));
    const restricted = entries.length > 0 && entries.every((e) => e.port !== undefined || e.path !== undefined);
    const excluded = outParts.filter((e) => matchesEntry(host, e.host));
    if (!restricted && excluded.length === 0) continue;

    for (const c of contactsFor(host, args, extraTlds)) {
      const allowed =
        !restricted ||
        entries.some(
          (e) =>
            (e.port === undefined || e.port === c.port) &&
            (e.path === undefined || (c.path !== undefined && pathWithin(c.path, e.path))),
        );
      const hit = excluded.find(
        (e) =>
          (e.port === undefined || c.port === "any" || e.port === c.port) &&
          (e.path === undefined ? e.port !== undefined : c.path !== undefined && pathWithin(c.path, e.path)),
      );
      if (allowed && !hit) continue;
      offences.push(describeOffence(host, c, entries, restricted));
      break;
    }
  }
  return offences;
}

function describeOffence(host: string, c: Contact, entries: ScopeEntryParts[], restricted: boolean): string {
  const where = c.port === "any" ? `${host} (no port named)` : `${host}:${c.port}${c.path ?? ""}`;
  if (!restricted) return `${where} - excluded by out-of-scope`;
  const ports = [...new Set(entries.map((e) => e.port).filter((p) => p !== undefined))];
  const paths = [...new Set(entries.map((e) => e.path).filter((p) => p !== undefined))];
  const allowed = [ports.length ? `port ${ports.join(", ")}` : "", paths.length ? `path ${paths.join(", ")}` : ""].filter(Boolean).join("; ");
  return `${where} - scope allows only ${allowed} on this host`;
}
