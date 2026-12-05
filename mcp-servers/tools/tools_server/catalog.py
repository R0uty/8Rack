"""The fixed catalog of CLI tools this server exposes.

Each entry becomes one MCP tool whose single `args` parameter is the argv appended after a fixed
`executable` + `default_args` prefix - the same split 8Rack's own ExecTools use (defaultArguments vs
caller-supplied arguments). The description is what 8Rack shows the model, so it says what the tool is
and the shape of `args`. Keeping the catalog fixed - not "run any command" - is a deliberate boundary:
the server only ever runs these programs, with argv the operator can read in the approval card.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass

# A tool id is shown to the model and used as the MCP tool name, and 8Rack namespaces it as
# "<serverId>.<id>" - keep it to characters that survive all of that unambiguously.
TOOL_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")


class CatalogError(Exception):
    """A catalog entry is malformed - raised at startup so a bad catalog fails loudly, not per call."""


@dataclass(frozen=True)
class CommandSpec:
    id: str
    description: str
    # Binary name (resolved on PATH at call time) or an absolute path.
    executable: str
    # Always prepended before the caller-supplied args.
    default_args: tuple[str, ...] = ()
    # Per-tool override of Settings.command_timeout_s, in seconds. None uses the server default.
    timeout_s: float | None = None
    # Arguments refused outright, as an exact argument or "<flag>=...". For options that turn a scanner
    # into a way to run code or commands on this host (sqlmap --eval/--os-shell, naabu -nmap-cli), write
    # files here, or pull data out of the target - a human approves each call, but an approval card
    # full of flags is easy to wave through, and none of these are needed to find or show a bug.
    blocked_args: tuple[str, ...] = ()
    # Single-letter options refused however they're written - "-K x", "-Kx", or bundled as "-sK" - for
    # tools that parse short options getopt-style (curl). blocked_args alone only sees "-K" on its own.
    blocked_short_flags: str = ""
    # Options refused by prefix, for families that grow every release (curl's --expand-*, --proxy-*).
    blocked_prefixes: tuple[str, ...] = ()
    # An allowlist, for a tool that runs without approval: returns the first argument it doesn't accept
    # (or a short reason), None when every argument is fine. Checked after the block lists.
    check_args: Callable[[list[str]], str | None] | None = None
    # The name of an extra string parameter whose value is piped to the command's stdin (write_file's
    # "content"). None for every tool that takes only args - their stdin is closed.
    stdin_param: str | None = None


def validate_catalog(catalog: tuple[CommandSpec, ...]) -> None:
    seen: set[str] = set()
    for spec in catalog:
        if not TOOL_ID_RE.match(spec.id):
            raise CatalogError(f"Tool id {spec.id!r} must be lowercase letters, digits and underscores, starting with a letter.")
        if spec.id in seen:
            raise CatalogError(f"Tool id {spec.id!r} is listed more than once.")
        seen.add(spec.id)
        if not spec.executable:
            raise CatalogError(f"Tool {spec.id!r} has no executable.")
        if spec.timeout_s is not None and spec.timeout_s <= 0:
            raise CatalogError(f"Tool {spec.id!r} has a non-positive timeout.")
        for flag in spec.blocked_args:
            if not flag:
                raise CatalogError(f"Tool {spec.id!r} has an empty blocked argument.")
        if not all(c.isascii() and c.isalnum() for c in spec.blocked_short_flags):
            raise CatalogError(f"Tool {spec.id!r} has a blocked short flag that isn't a letter or digit.")
        if spec.stdin_param is not None and (spec.stdin_param == "args" or not TOOL_ID_RE.match(spec.stdin_param)):
            raise CatalogError(f"Tool {spec.id!r} has an invalid stdin parameter name {spec.stdin_param!r}.")


def blocked_arg(spec: CommandSpec, args: list[str]) -> str | None:
    """The first argument the spec refuses, or None. "--os-shell" and "--os-shell=x" both match
    "--os-shell"; "--os-shellx" doesn't. A single-dash argument holding any of blocked_short_flags
    matches too ("-sKcfg" is -s plus -K cfg to curl)."""

    for arg in args:
        if any(arg.startswith(prefix) for prefix in spec.blocked_prefixes):
            return arg
        if spec.blocked_short_flags and arg.startswith("-") and not arg.startswith("--"):
            if any(c in spec.blocked_short_flags for c in arg[1:]):
                return arg
        for flag in spec.blocked_args:
            if arg == flag or arg.startswith(flag + "="):
                return arg
    return spec.check_args(args) if spec.check_args else None


def _args_hint(example: str) -> str:
    return f" args is the argv after the fixed command, e.g. {example}."


_CURL_PROTOCOLS = ("--proto", "=http,https", "--proto-redir", "=http,https")
_CURL_BLOCKED = ("-K", "--config", "--proto", "--proto-redir")
# Options that change where curl connects (a proxy, another host or socket, its own DNS) or read files
# and environment variables into the request (--variable name@file / %ENV, then --expand-*). The
# scope check reads the URL; none of these show up there.
_CURL_BLOCKED_PREFIXES = (
    "--variable", "--expand-", "--proxy", "--preproxy", "--socks", "--connect-to", "--resolve",
    "--doh-url", "--unix-socket", "--abstract-unix-socket",
)
_CURL_BLOCKED_SHORT = "Kx"

_HTTP_REQUEST_FLAGS = frozenset({"-s", "--silent", "-I", "--head", "-k", "--insecure", "-v", "--verbose", "--compressed"})
_HTTP_REQUEST_VALUE_FLAGS = frozenset({"-H", "--header", "-A", "--user-agent"})
_HTTP_URL_RE = re.compile(r"^https?://", re.IGNORECASE)


def _one_http_url(args: list[str]) -> str | None:
    """http_request's allowlist: exactly one http(s):// URL, plus headers, a user agent and a few
    read-only flags. No redirects (-L): an in-scope server could send the request anywhere, 8Rack's
    own API included. A header value can't start with "@", which reads headers from a file."""

    urls = 0
    i = 0
    while i < len(args):
        arg = args[i]
        if arg in _HTTP_REQUEST_FLAGS:
            i += 1
        elif arg in _HTTP_REQUEST_VALUE_FLAGS:
            if i + 1 >= len(args) or args[i + 1].startswith("@"):
                return args[i + 1] if i + 1 < len(args) else arg
            i += 2
        elif _HTTP_URL_RE.match(arg):
            urls += 1
            if urls > 1:
                return arg
            i += 1
        else:
            return arg
    return None if urls == 1 else "(exactly one http:// or https:// URL is needed)"


# http_request runs without approval by default (a passive lookup), so it only reads: no method, body,
# upload or output file. Anything else is the curl tool, which asks first.
_HTTP_REQUEST_BLOCKED = _CURL_BLOCKED + (
    "--request", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--json",
    "--form", "--form-string", "--upload-file", "--output", "--output-dir", "--remote-name",
    "--remote-name-all", "--create-dirs",
)


# The default roster - recon/scanning tools that belong on a scanning host. None of these need to be
# installed for the server to start or for its tests to pass; a missing binary surfaces as a failed
# run with a clear message when a tool is actually called.
DEFAULT_CATALOG: tuple[CommandSpec, ...] = (
    CommandSpec(
        id="nmap",
        description="Network port/service scanner (nmap)." + _args_hint('["-sV", "-T4", "127.0.0.1"]'),
        executable="nmap",
        timeout_s=600,
    ),
    CommandSpec(
        id="httpx",
        description="HTTP prober (ProjectDiscovery httpx) - probes hosts/URLs for live web services."
        + _args_hint('["-silent", "-title", "-status-code", "-u", "https://example.com"]'),
        executable="httpx",
    ),
    CommandSpec(
        id="nuclei",
        description="Template-based vulnerability scanner (nuclei)." + _args_hint('["-silent", "-u", "https://example.com"]'),
        executable="nuclei",
        timeout_s=900,
    ),
    CommandSpec(
        id="subfinder",
        description="Passive subdomain enumeration (subfinder)." + _args_hint('["-silent", "-d", "example.com"]'),
        executable="subfinder",
    ),
    CommandSpec(
        id="dig",
        description="DNS lookup (dig)." + _args_hint('["+short", "example.com", "A"]'),
        executable="dig",
        timeout_s=30,
    ),
    CommandSpec(
        id="whois",
        description="WHOIS registration lookup (whois)." + _args_hint('["example.com"]'),
        executable="whois",
        timeout_s=30,
    ),
    CommandSpec(
        id="ffuf",
        description="Web fuzzer (ffuf) - directory/parameter discovery." + _args_hint('["-u", "https://example.com/FUZZ", "-w", "wordlist.txt"]'),
        executable="ffuf",
        timeout_s=600,
    ),
    CommandSpec(
        id="katana",
        description="Web crawler (katana) - collects URLs/endpoints." + _args_hint('["-silent", "-u", "https://example.com"]'),
        executable="katana",
        timeout_s=600,
    ),
    # Web vulnerability scanners. Parsers emit potential findings only - a validator or a human confirms.
    CommandSpec(
        id="nikto",
        description="Web server scanner (nikto) - misconfigurations, default files, missing headers."
        + _args_hint('["-h", "https://example.com"]'),
        executable="nikto",
        default_args=("-ask", "no", "-nointeractive"),
        timeout_s=900,
    ),
    CommandSpec(
        id="sqlmap",
        description="SQL injection tester (sqlmap), non-interactive. Finds and shows the injection point; "
        "data dumping and OS/file access are refused." + _args_hint('["-u", "https://example.com/item.php?id=1"]'),
        executable="sqlmap",
        default_args=("--batch", "--disable-coloring"),
        timeout_s=900,
        blocked_args=(
            "--eval", "--shell", "--wizard", "--sqlmap-shell",
            "--os-shell", "--os-pwn", "--os-cmd", "--os-smbrelay", "--os-bof", "--priv-esc",
            "--file-read", "--file-write", "--file-dest",
            "--sql-shell", "--sql-query", "--sql-file",
            "--reg-read", "--reg-add", "--reg-del",
            "--dump", "--dump-all", "--passwords", "--search",
        ),
    ),
    CommandSpec(
        id="dalfox",
        description="XSS scanner (dalfox)." + _args_hint('["url", "https://example.com/search?q=1", "--silence"]'),
        executable="dalfox",
        timeout_s=600,
        # "server" and "mcp" start a listening service instead of a scan.
        blocked_args=("server", "mcp"),
    ),
    CommandSpec(
        id="wpscan",
        description="WordPress scanner (wpscan), JSON output - version, plugins, themes, known issues. "
        "Password attacks are refused." + _args_hint('["--url", "https://example.com"]'),
        executable="wpscan",
        default_args=("--no-banner", "--format", "json"),
        timeout_s=600,
        blocked_args=("--passwords", "-P", "--usernames", "-U"),
    ),
    # Recon breadth.
    CommandSpec(
        id="naabu",
        description="Fast port scanner (naabu), one host:port per line." + _args_hint('["-host", "example.com", "-top-ports", "1000"]'),
        executable="naabu",
        default_args=("-silent",),
        timeout_s=600,
        # Both run nmap as a command string on this host.
        blocked_args=("-nmap-cli", "-nmap"),
    ),
    CommandSpec(
        id="dnsx",
        description="DNS resolver/brute-forcer (dnsx)." + _args_hint('["-resp", "-a", "-d", "example.com", "-w", "wordlists/subdomains.txt"]'),
        executable="dnsx",
        default_args=("-silent",),
        timeout_s=300,
    ),
    CommandSpec(
        id="gau",
        description="Known URLs from web archives and crawl indexes (gau). Archived, not checked live."
        + _args_hint('["example.com"]'),
        executable="gau",
        timeout_s=300,
    ),
    CommandSpec(
        id="waybackurls",
        description="Known URLs from the Wayback Machine (waybackurls). Archived, not checked live."
        + _args_hint('["example.com"]'),
        executable="waybackurls",
        timeout_s=300,
    ),
    CommandSpec(
        id="whatweb",
        description="Web technology fingerprinting (whatweb)." + _args_hint('["https://example.com"]'),
        executable="whatweb",
        default_args=("--color=never",),
        timeout_s=120,
        # An inline plugin is Ruby code run on this host.
        blocked_args=("--custom-plugin",),
    ),
    CommandSpec(
        id="wafw00f",
        description="Web application firewall detection (wafw00f)." + _args_hint('["https://example.com"]'),
        executable="wafw00f",
        timeout_s=120,
    ),
    # Content discovery.
    CommandSpec(
        id="feroxbuster",
        description="Recursive content discovery (feroxbuster)."
        + _args_hint('["-u", "https://example.com", "-w", "wordlists/common.txt"]'),
        executable="feroxbuster",
        default_args=("--no-state", "--quiet"),
        timeout_s=600,
    ),
    CommandSpec(
        id="gobuster",
        description="Directory brute-forcing (gobuster dir mode)."
        + _args_hint('["dir", "-q", "-u", "https://example.com", "-w", "wordlists/common.txt"]'),
        executable="gobuster",
        timeout_s=600,
    ),
    CommandSpec(
        id="arjun",
        description="Hidden HTTP parameter discovery (arjun)." + _args_hint('["-u", "https://example.com/search"]'),
        executable="arjun",
        timeout_s=600,
    ),
    # TLS.
    CommandSpec(
        id="sslscan",
        description="TLS/SSL configuration check (sslscan) - protocols, ciphers, certificate, heartbleed."
        + _args_hint('["example.com:443"]'),
        executable="sslscan",
        default_args=("--no-colour",),
        timeout_s=120,
    ),
    # HTTP, DNS and the workspace file tools (moved from 8Rack's local executor, 2026-12-05). curl only
    # speaks http(s), for the first request and any redirect, so a file:// URL never reads this host's
    # disk; -K/--config would read a file of arbitrary further options.
    CommandSpec(
        id="http_request",
        description="One HTTP(S) GET (or HEAD with -I) of exactly one http:// or https:// URL, response headers "
        "shown, 15s cap, no redirects followed (curl). Allowed flags: -H <header>, -A <user agent>, -I, -k, -v, "
        "--compressed. Anything else - methods, bodies, files, proxies - is refused: use curl for those." + _args_hint('["https://example.com"]'),
        executable="curl",
        default_args=_CURL_PROTOCOLS + ("-s", "-i", "--max-time", "15"),
        timeout_s=20,
        blocked_args=_HTTP_REQUEST_BLOCKED,
        blocked_short_flags="KXdFTOox",
        blocked_prefixes=_CURL_BLOCKED_PREFIXES,
        check_args=_one_http_url,
    ),
    CommandSpec(
        id="curl",
        description="HTTP(S) client (curl) for requests http_request can't express - methods, headers, bodies."
        + _args_hint('["-s", "-X", "POST", "-d", "a=1", "https://example.com/form"]'),
        executable="curl",
        default_args=_CURL_PROTOCOLS,
        timeout_s=60,
        blocked_args=_CURL_BLOCKED,
        blocked_short_flags=_CURL_BLOCKED_SHORT,
        blocked_prefixes=_CURL_BLOCKED_PREFIXES,
    ),
    CommandSpec(
        id="nslookup",
        description="DNS lookup (nslookup)." + _args_hint('["example.com"]'),
        executable="nslookup",
        timeout_s=30,
    ),
    # Workspace files. Paths are confined to TOOLS_WORKSPACE_ROOT like every other path argument.
    CommandSpec(
        id="read_file",
        description="Prints a file from the scanning host's workspace (cat)." + _args_hint('["notes/targets.txt"]'),
        executable="cat",
        timeout_s=10,
    ),
    CommandSpec(
        id="write_file",
        description="Writes `content` to a file in the scanning host's workspace, creating or replacing it (tee). "
        "The folder must exist." + _args_hint('["notes/summary.txt"]'),
        executable="tee",
        timeout_s=10,
        stdin_param="content",
    ),
    CommandSpec(
        id="list_directory",
        description="Lists a folder in the scanning host's workspace (ls -la)." + _args_hint('["."]'),
        executable="ls",
        default_args=("-la",),
        timeout_s=10,
    ),
    CommandSpec(
        id="search_files",
        description="Finds files in the scanning host's workspace by name (find). Running or deleting files is refused."
        + _args_hint('[".", "-name", "*.txt"]'),
        executable="find",
        timeout_s=30,
        blocked_args=("-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"),
    ),
    CommandSpec(
        id="grep",
        description="Searches file contents in the scanning host's workspace (grep)." + _args_hint('["-rn", "password", "loot/"]'),
        executable="grep",
        timeout_s=30,
    ),
)


def default_catalog() -> tuple[CommandSpec, ...]:
    validate_catalog(DEFAULT_CATALOG)
    return DEFAULT_CATALOG
