# 8Rack tools MCP server

Every tool 8Rack runs, as an MCP server: a fixed catalog of CLI tools (see "What it runs" below) over
streamable HTTP, returning raw stdout, stderr and exit code - the shape 8Rack's parsers expect. 8Rack
has no local executor, so without this server no tool runs. It runs on the scanning host, so scans
come from that host's address, not the machine running 8Rack.

**8Rack keeps every decision.** The model asks, a human approves (unless that tool's approval switch
is off in Tools → MCP servers; passive lookups start off), scope is checked (at request and confirm
time), and only then does 8Rack call this server. The server can't tell an approved request
from an unapproved one - it trusts the bearer token. Treat that token like a credential for the
scanning host: anyone holding it can run scans. See "Decided: HTTP to a separate scanning host" in the
repo's `DEVELOPMENT.md`.

Discovered tools arrive in 8Rack **disabled**; a human enables each one in Tools → MCP servers before
an agent can call it.

## Run it

Needs Python 3.11+. The catalog's binaries (nmap, httpx, ...) need to be installed on this host for the
tools that use them to work - a missing binary surfaces as a failed run with a clear message, not a
startup error.

```bash
cd mcp-servers/tools
python3 -m venv .venv
.venv/bin/pip install -e '.[test]'
cp .env.example .env    # set TOOLS_MCP_TOKEN and TOOLS_WORKSPACE_ROOT
.venv/bin/python -m tools_server
```

Then in `backend/.env` (loopback example; use `https://` for a real remote host):

```bash
MCP_SERVERS=tools=http://127.0.0.1:8767/mcp
MCP_TOKEN_TOOLS=<the same value as TOOLS_MCP_TOKEN>
```

Restart the backend, open Tools → MCP servers, and enable the tools you want agents to use.

## In a Kali container

One way to get a scanning host on the same machine as 8Rack is a Kali container with the tools and
this server installed in it, saved as an image and run with Docker Compose.

1. Start a container from `kalilinux/kali-rolling`, mounting a host folder at `/workspace`.
2. Install the tools (see "What it runs" below) and `libcap2-bin`.
3. Copy this directory to `/opt/8rack-tools` and install it there, as in "Run it". In its `.env`, set
   `TOOLS_WORKSPACE_ROOT` to a folder under `/workspace`, for example `/workspace/8rack`.
4. Add an unprivileged user and give it the tools' state, the server's `.env` and the workspace:

   ```bash
   useradd -u 1000 -U -m -d /home/tools -s /usr/sbin/nologin tools
   cp -a /root/.config/{httpx,katana,nuclei,subfinder,ffuf} /home/tools/.config/   # whatever exists
   cp -a /root/.local/nuclei-templates /home/tools/.local/
   chown -R tools:tools /home/tools /workspace/8rack
   chown tools:tools /opt/8rack-tools/.env && chmod 600 /opt/8rack-tools/.env
   # Raw-socket scans (nmap -sS, naabu SYN) as that user. /usr/bin/nmap is a wrapper script;
   # the capability goes on the real binary.
   setcap cap_net_raw+eip /usr/lib/nmap/nmap
   setcap cap_net_raw+eip /usr/bin/naabu
   ```
5. Save the container as an image:

   ```bash
   docker commit \
     --change 'USER tools' --change 'ENV HOME=/home/tools' \
     --change 'WORKDIR /opt/8rack-tools' \
     --change 'CMD ["/opt/8rack-tools/.venv/bin/python", "-m", "tools_server"]' \
     <container> kali-ai:8rack-tools
   ```

   The image then starts the server on its own, as `tools`.
6. Run the image with a `docker-compose.yml` like this:

```yaml
services:
  kali-ai:
    image: kali-ai:8rack-tools
    pull_policy: never        # built locally with docker commit, not in a registry
    container_name: kali-ai
    restart: unless-stopped
    ports:
      - "127.0.0.1:8767:8767" # only on the host's loopback
    environment:
      TOOLS_MCP_HOST: 0.0.0.0
      TOOLS_MCP_ALLOWED_HOST: 127.0.0.1
      TOOLS_MCP_PUBLISHED_ON_LOOPBACK: "1"
      NMAP_PRIVILEGED: "1"
    cap_drop: [ALL]
    cap_add: [NET_RAW]        # for the file capabilities above
    extra_hosts:
      - "host.docker.internal:host-gateway"
    volumes:
      - ./workspace:/workspace
```

`docker compose up -d` starts the container. Point `backend/.env` at `http://127.0.0.1:8767/mcp`, as
in "Run it".

**About this setup:**
- **The token is in the image.** The `.env`, and so the token, is saved inside the image. Don't push
  the image to a registry.
- **Its own network, not the host's.** The tools can't reach anything listening only on the host's
  127.0.0.1 - 8Rack's API, Ollama, the RAG server. With host networking they could, and a
  prompt-injected agent could read 8Rack's API through a tool that runs without approval. The cost: a
  scan of `127.0.0.1` scans the container, and a lab target on this machine has to listen on all
  interfaces and be scanned as `host.docker.internal`. Scans of real targets leave through Docker's NAT,
  from this machine's address.
- **`TOOLS_MCP_PUBLISHED_ON_LOOPBACK=1`** lets the server bind the container's interface over plain
  http, because Docker publishes the port only on the host's 127.0.0.1 and 8Rack connects to that. It
  needs `TOOLS_MCP_ALLOWED_HOST=127.0.0.1`. Don't publish the port on any other address.
- **Not root.** The server and every tool run as `tools`, with all capabilities dropped except
  `NET_RAW`, which only nmap and naabu get (through file capabilities). Don't add
  `no-new-privileges`: it turns file capabilities off.
- **Changing the server or adding a tool.** `docker cp` the server code in, or `docker exec -u root`
  to install a tool (the container has no capability to `setcap` or `chown`; do that in a temporary
  `docker run -u root ... sleep` container from the image). Then `docker commit` again, with the
  `--change` lines above, or the next `docker compose up --force-recreate` brings back the old image.
  A container started with `docker run` instead of Compose has to be removed before `docker compose up`
  can create one with the same name.

## HTTPS and a remote host

8Rack refuses plain `http` to anything but localhost, so a real scanning host must serve HTTPS. Two
ways:

- **Direct TLS:** set `TOOLS_MCP_HOST` to the interface to bind, and point `TOOLS_MCP_TLS_CERTFILE` /
  `TOOLS_MCP_TLS_KEYFILE` at a cert/key pair.
- **Behind a TLS proxy:** bind loopback (or set `TOOLS_MCP_BEHIND_TLS_PROXY=1`), and let nginx/caddy
  terminate TLS and forward to the server. Set `TOOLS_MCP_ALLOWED_HOST` to the proxy's public
  hostname so the DNS-rebinding guard accepts it.

The bearer token is required on every request either way. The token and cert paths live only in
`.env`, never in the repo.

## Tests

```bash
.venv/bin/python -m pytest -q
```

## What it runs

A fixed catalog in `tools_server/catalog.py` - never an arbitrary command. Each tool runs
`<executable> <fixed default args> <the args 8Rack sends>`, argv only (no shell), in
`TOOLS_WORKSPACE_ROOT`, with a per-tool timeout and output capped at `TOOLS_MAX_OUTPUT_BYTES` per
stream. Path-shaped arguments are confined to the workspace. On timeout or when 8Rack disconnects, the
whole process group is killed.

While a command runs, its output goes to 8Rack as MCP progress notifications (the first piece at once,
then at most every 0.5 s or 4 KB), so the approval queue shows a long scan as it goes. Responses are SSE
for that reason. The result at the end is the same as before.

`TOOLS_SOURCE_ADDRESS` (optional, an IP) is the address this host's scans leave from, as you know it. It is
sent with every tool listing, and 8Rack's approval card warns when a mission registered other addresses.
It is never detected: that would mean asking an outside service.

| Group | Tools |
|---|---|
| Recon | nmap, naabu, httpx, subfinder, dnsx, dig, whois, gau, waybackurls, whatweb, wafw00f, katana |
| Content discovery | ffuf, feroxbuster, gobuster, arjun |
| Vulnerability scanners | nuclei, nikto, sqlmap, dalfox, wpscan |
| TLS | sslscan |
| Web | http_request (one request, headers shown, 15 s), curl |
| DNS | nslookup |
| Workspace files | read_file (cat), write_file (tee, content on stdin), list_directory (ls -la), search_files (find), grep |

Each has a parser in 8Rack (`backend/src/parsers/`), which reads the output format the tool's fixed
default arguments produce. Install the ones you want on this host. On Kali all but three are an
`apt install` of the tool's own name:
- httpx is packaged as `httpx-toolkit`: link `/usr/bin/httpx-toolkit` as `/usr/local/bin/httpx`;
- gau is packaged as `getallurls`: link `/usr/bin/getallurls` as `/usr/local/bin/gau`;
- waybackurls isn't packaged: `go install github.com/tomnomnom/waybackurls@latest`.

Each listed tool carries `_meta["8rack/installed"]`, checked on every list, and 8Rack's setup
checklist shows any enabled tool that isn't installed here, with the command to install it.

**Refused arguments.** Some options would make a scanner run code or commands on this host, write
files here, or pull data out of the target. They are refused before anything runs (`blocked_args` in
the catalog):
- sqlmap: `--eval`, `--os-shell` and the other `--os-*` options, `--file-*`, `--sql-shell` and
  `--sql-query`, `--dump` and `--dump-all`;
- naabu: `-nmap-cli`;
- whatweb: `--custom-plugin`;
- wpscan: password attacks;
- dalfox: `server` mode;
- curl and http_request: `-K`/`--config` (attached or bundled too: `-Kfile`, `-sK`), and changing
  `--proto`/`--proto-redir`. Both always run with `--proto =http,https --proto-redir =http,https`, so a
  `file://` URL can't read this host's disk;
- curl and http_request: also `--variable`/`--expand-*` (they read files and environment variables into
  the request), proxies (`-x`, `--proxy*`, `--preproxy`, `--socks*`), `--connect-to`, `--resolve`,
  `--doh-url` and the unix-socket options;
- http_request takes an allowlist instead: exactly one `http://`/`https://` URL plus `-H`, `-A`, `-I`,
  `-k`, `-v`, `-s` and `--compressed` - no redirects, no header from a file. 8Rack runs it without
  approval by default, so it only reads; curl takes the other options and asks first;
- search_files (find): `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete` and the `-fprint*`/`-fls` options
  that write files.

Path-shaped arguments must resolve inside the workspace, including the value of `--opt=value`, a value
attached to a short option (`-o../x`) and a file named after any `@` (`@file`, `-d@file`,
`name=@file`, `name@file`).

**write_file** takes a second, required parameter, `content`, piped to `tee`'s stdin; its folder must
already exist.

**Wordlists** have to be inside `TOOLS_WORKSPACE_ROOT`, for example `wordlists/common.txt`. A
symlink out of it is refused like any other path outside, so copy the lists in rather than linking
to `/usr/share/wordlists`. On Kali, `apt install dirb seclists` and copy what you need, e.g.
`/usr/share/seclists/Discovery/Web-Content/common.txt` to `wordlists/common.txt` and
`Discovery/DNS/subdomains-top1million-5000.txt` to `wordlists/subdomains.txt` (the names the tool
hints use).
