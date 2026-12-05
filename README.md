<p align="center">
  <img src="frontend/public/8Rack.png" width="220" alt="8Rack logo" />
</p>

<h1 align="center">8Rack</h1>

<p align="center">
  A local, no-cloud AI-powered bug bounty factory — built on top of your own
  <a href="https://ollama.com">Ollama</a> models.
</p>

---

8Rack turns an authorized bug-bounty engagement into a Mission that runs through a factory
pipeline — Scope → Recon → Asset Discovery → Enumeration → Analysis → Vulnerability Discovery →
Validation → Evidence → Report → Human Review — with purpose-built agents doing the work, real tool
execution on a scanning host (nmap, ffuf, nuclei, httpx, and more) gated behind human confirmation
(switchable per tool, off by default only for passive lookups), and a
Factory Director that reads a mission's scope/assets/findings and drives that pipeline forward on
its own between approvals. Everything a mission produces — assets, work orders, findings, evidence,
reports — is scoped to that mission and stays on your machine, with no accounts, no database, and no
cloud storage.

**In progress: tools and the knowledge base are moving behind [MCP](https://modelcontextprotocol.io)
servers.** The model stays on your machine. The recon tools move to an MCP server on a separate scanning
host, and the knowledge base to one on this machine, next to Ollama. 8Rack keeps every approval, scope
check and record. See
[Moving tools and RAG to MCP servers](#moving-tools-and-rag-to-mcp-servers) below.

## Features

- **Missions** — one authorized engagement (target/program, scope, out-of-scope, rules of
  engagement) that everything else is scoped to. A mission's `status` tracks its position in the
  factory pipeline (Draft → Ready → Recon → Investigating → Validating → Reporting → Review →
  Completed, plus Paused/Cancelled), auto-advanced by the Factory Director as work completes.
- **Scope Engine** — every tool execution is checked against a mission's configured scope before it
  runs; an out-of-scope target is blocked, explained, and logged to the mission's Activity Timeline
  — centralized in one place, not re-implemented per agent.
- **Asset Inventory** — a real, deduplicated store of everything discovered about a mission
  (domains, subdomains, URLs, IPs, ports, services, APIs, technologies), with a parent/child
  relationship tree (e.g. `example.com` → `api.example.com` → `443` → a REST API) and full
  `firstSeen`/`lastSeen`/`discoveredBy` provenance.
- **Factory Director** — a rule-based planner above the multi-agent orchestrator: reads a mission's
  scope, assets, and findings, creates Security Work Orders (Recon → Enumeration → Validation),
  assigns them to the right agent, and auto-chains through everything that doesn't need your
  approval — pausing exactly where a tool confirmation or validation verdict needs a human.
- **Security Work Orders** — a trackable unit of agent work (objective, target, priority,
  dependencies, related assets/findings) backed by a real Orchestrator task underneath, so a work
  order can request tools and pause for confirmation just like any other agent task.
- **Tools on a scanning host** — 30 real recon and web tools (`nmap`, `ffuf`, `nuclei`, `httpx`,
  `subfinder`, `sqlmap`, `http_request`, workspace file tools, and more) run on an MCP tool server
  ([`mcp-servers/tools/`](mcp-servers/tools/), for example in a Kali container), never as processes
  on this machine. Each agent can be restricted to its own allowed subset. **A tool asks for your
  approval before it runs** unless you switch that off for it; only passive lookups (dig, whois,
  httpx, http_request, ...) start switched off. Scope is checked on every run either way.
- **Orchestrator** — the autonomous tool-calling loop every Work Order runs on: an agent reasons
  about an objective, requests a tool, pauses for your Approve/Reject, feeds the result back, and
  repeats until it has an answer — with configurable loop-prevention caps.
- **Security Scanners (Scan Profiles)** — chain several recon tools into one named, repeatable scan
  (Quick Recon, Subdomain Discovery, Web App Scan, Full Port Scan) — preview every resolved command,
  confirm once, and the whole chain runs with live per-step progress; a step failing doesn't abort
  the rest.
- **Findings Engine** — tool output is automatically parsed into structured, deduplicated findings
  and correlated into a mission-wide graph (target → port → service/tech → vulnerability). Includes
  an on-demand **CVE lookup** against the public NVD database for any technology finding, and
  AI-powered "explain this finding" triage.
- **Finding Validation** — a Vulnerability Validator agent reviews a potential finding's evidence
  against an explicit checklist (reproducible? in scope? evidence sufficient? impact realistic?
  duplicate? right severity?) and promotes it to Confirmed/False Positive/Duplicate — findings are
  never auto-confirmed.
- **Evidence** — every finding carries its own trace of HTTP requests/responses, terminal output,
  tool results, and agent reasoning behind it, browsable mission-wide.
- **Report generation** — select a set of findings and generate one Markdown report, tracked through a
  Draft → AI Generated → Human Review → Ready → Submitted status, with history, an in-app viewer, and
  Markdown export. The Report Writer agent writes only the summary, impact and remediation. Evidence
  and reproduction come from the tool runs 8Rack actually recorded, and anything it can't match to
  real tool output is labelled unverified.
- **Knowledge base (RAG)** — index your own workspace codebase via a local Ollama embedding model;
  agents can search it as a read-only tool. Built in, or served by the RAG MCP server in
  `mcp-servers/rag/` on the same machine.
- **MCP servers** — connect 8Rack to MCP servers over HTTPS with a token per server; the Tools page
  lists each server's state and the tools it offers. Agents reach the knowledge base server through
  their search tool. A tool server's tools start disabled; enable one and agents can call it, behind
  the approval switch and scope checks. The tool server is in [`mcp-servers/tools/`](mcp-servers/tools/).
- **A focused UI** — one mission picked in the sidebar, a Factory Dashboard (pipeline, approval queue,
  live stats) as the default view, and a dark/light theme. Seven top-level views: Factory, Work Orders,
  Assets, Findings, Reports, Agents, Tools.

Everything runs through the backend — the frontend never talks to Ollama directly.

## Default agents

| Agent | Role |
| --- | --- |
| **Planner** | Breaks large objectives into smaller, actionable tasks. |
| **Recon Agent** | Generates reconnaissance strategies and tool commands for authorized targets. |
| **Web Analyzer** | Analyzes HTTP responses, headers, technologies, and potential attack surfaces. |
| **Code Assistant** | Generates scripts, automation, and proof-of-concept code. |
| **Output Parser** | Converts raw tool output into structured findings. |
| **Vulnerability Validator** | Reviews findings, eliminates false positives, and estimates severity. |
| **Report Writer** | Writes a report's summary, impact and remediation. Evidence and reproduction are added from recorded tool runs, never by the model. |
| **General Assistant** | Answers general cybersecurity and programming questions. |

Agent configs live in `backend/data/agents/*.json` (one file per agent) and are reloaded live —
edit or add one and hit "Reload" in the sidebar, no restart needed.

## Structure

```
8Rack/
├── backend/       # Express + TypeScript API server wrapping the Ollama REST API
├── frontend/      # React + TypeScript + Vite UI
└── mcp-servers/
    ├── rag/       # Python MCP server for the knowledge base (optional - see its README)
    └── tools/     # Python MCP server that runs every tool on a scanning host (needed for tool runs - see its README)
```

See `CLAUDE.md` for a fuller architecture overview, and `DEVELOPMENT.md` for how the system works and
why.

## Moving tools and RAG to MCP servers

Every tool runs on an MCP tool server, ideally on a separate scanning host (since 2026-12-05 there is
no local executor). A separate host is a much stronger boundary than an argument check on this
machine, and it gives 8Rack a real plugin boundary for tools. The knowledge base can move behind an
MCP server too.

**What changes:** 8Rack becomes an MCP client. It connects to each server over HTTPS with a bearer
token and calls the server's tools instead of starting processes itself. The model is unaffected: it
still runs in your local Ollama.

**What stays in 8Rack:** every decision. Servers only execute.

- You approve each tool run before it happens, unless you switched approval off for that tool.
- Scope checks, enabled/disabled tools, findings, assets, history and the Activity Timeline stay here.
- Tool names and descriptions from a server are treated as untrusted. Tools a server offers start
  disabled until you turn them on.

**Things to know before you set up a scanning host:**

- The server can't tell an approved request from an unapproved one, so anyone else holding its token
  can run scans without approval. Treat the token like a password for that host.
- Targets see the scanning host's IP address, not your machine's. Some programs require registered
  source IPs.

| Step | Status |
| --- | --- |
| 1. MCP client: connect to servers and list their tools on Tools → MCP servers | Done |
| 2. Knowledge base on an MCP server (`mcp-servers/rag/`, set `MCP_RAG_SERVER`) | Done |
| 3. Tools on an MCP server (`mcp-servers/tools/`), running beside the local tools, and the switch to enable MCP tools | Done |
| 4. Every tool on the tool server, local tool execution removed | Done (2026-12-05) |

Setup for what exists now is under [Configuration](#configuration) (`MCP_SERVERS`, `MCP_TOKEN_<ID>`,
`MCP_RAG_SERVER`, `MCP_TOOL_TIMEOUT_MS`), and each server's own setup is in its README
(`mcp-servers/rag/`, `mcp-servers/tools/`). The tool server runs a fixed catalog of tools (see its
README) and returns raw output for 8Rack's parsers. A scanning host must serve HTTPS; on the same
machine it runs on loopback.
A summary of the design is in `DEVELOPMENT.md` under "Knowledge base and MCP". The full reasoning is in
`docs/history/development-3-mcp-and-review.md`, and the remaining steps are in `TODO.md`.

## Requirements

- Node.js 20+
- [Ollama](https://ollama.com) running locally (`ollama serve`), default at `http://localhost:11434`
- To run any tool: the tool server (`mcp-servers/tools/`), on loopback or reachable over HTTPS (see
  [Moving tools and RAG to MCP servers](#moving-tools-and-rag-to-mcp-servers))

## Getting started

First-time setup:

```bash
cd backend && cp .env.example .env && npm install && cd ..
cd frontend && npm install && cd ..
```

Then, either run both dev servers with one command:

```bash
./start.sh
```

It prints a link, `http://localhost:5173/#token=...`. Open that one, once per browser: the token in it
lets the browser use the API, and the browser keeps it. Without it every request gets a 401. The token
lives in `backend/data/api-token`; scripts send it as the `X-8Rack-Token` header.

or start them separately:

```bash
# Terminal 1 — backend
cd backend
npm run dev   # http://localhost:3001

# Terminal 2 — frontend
cd frontend
npm run dev   # http://localhost:5173
```

The frontend dev server proxies `/api/*` requests to the backend.

## Configuration

All backend configuration is via `backend/.env` (see `backend/.env.example`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | Backend port |
| `HOST` | `127.0.0.1` | Interface the backend binds to — loopback-only by default since there's no auth on this app; only widen it (e.g. `0.0.0.0`) if you deliberately want LAN access |
| `ALLOWED_HOSTS` | _(unset)_ | DNS-rebinding defense — Host-header allowlist (comma-separated, each including its port); defaults to `localhost`/`127.0.0.1`/`[::1]` on `PORT` when `HOST` is left at its default, not enforced when `HOST` is set to anything else |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Where Ollama is running |
| `CORS_ORIGIN` | `http://localhost:5173` | Allowed frontend origin |
| `WORKSPACE_ROOT` | `backend/workspace` | What the built-in knowledge-base index reads (tools use the tool server's own workspace) |
| `MAX_ORCHESTRATOR_TOOL_CALLS` | `20` | Orchestrator loop-prevention cap |
| `MAX_ORCHESTRATOR_TASK_TIME_MS` | `600000` | Orchestrator loop-prevention cap |
| `EMBEDDING_MODEL` | `nomic-embed-text` | Model used to embed the knowledge base — pull it first: `ollama pull nomic-embed-text` |
| `NVD_API_KEY` | _(unset)_ | Optional key for CVE lookups against the NVD database — raises the rate limit from 5 req/30s to 50 req/30s; lookups work fine unauthenticated if left unset |
| `NVD_REQUEST_TIMEOUT_MS` | `15000` | Bounds the outbound NVD CVE-lookup request |
| `OLLAMA_REQUEST_TIMEOUT_MS` | `60000` | Bounds Ollama's quick, non-generation calls (`/api/tags`, `/api/embed`) |
| `OLLAMA_CHAT_IDLE_TIMEOUT_MS` | `300000` | Bounds a streamed `/api/chat` generation by inactivity, not total duration — resets on every token received |
| `MAX_CONCURRENT_EXECUTIONS` | `5` | Global cap on real OS processes spawned at once across every caller (manual requests, Orchestrator tasks, Scan Profiles) |
| `MCP_SERVERS` | _(unset)_ | MCP servers to connect to, as comma-separated `id=url` entries (https, or http for localhost only). Their tools are listed on Tools → MCP servers; enable one there to let agents call it |
| `MCP_TOKEN_<ID>` | _(unset)_ | Bearer token for each server in `MCP_SERVERS` — the id upper-cased, hyphens as underscores (e.g. `MCP_TOKEN_TOOLS`). Never put it in the URL |
| `OLLAMA_NUM_CTX` | `16384` | Context window (tokens) for every agent call. Ollama's default of 2048 is too small for 8Rack's prompts and cuts them silently; the backend log warns if a prompt fills the window |
| `MCP_RAG_SERVER` | _(unset)_ | The id of the server in `MCP_SERVERS` that serves the knowledge base (e.g. `rag`). Unset keeps the built-in index |
| `MCP_REQUEST_TIMEOUT_MS` | `10000` | Bounds each discovery or knowledge-base request to an MCP server |
| `MCP_TOOL_TIMEOUT_MS` | `900000` | Bounds one MCP tool call (a scan can run for minutes); the tool server has its own per-command timeout too |

## Testing

```bash
cd backend && npm test     # Vitest, service-level unit tests
cd frontend && npm test    # Vitest + React Testing Library, hooks + components
```

Typecheck and lint:

```bash
cd backend && npm run typecheck
cd frontend && npx tsc -b && npm run lint
```

## Docs

- `CLAUDE.md` — architecture overview and commands, for quick orientation
- `DEVELOPMENT.md` — how the system works now, and why
- `TODO.md` — open work only
- `docs/history/` — build notes, audits and old plans, kept as written (index in its `README.md`)
