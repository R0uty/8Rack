# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

8Rack is a local, no-cloud AI-powered bug bounty factory built on top of a local
[Ollama](https://ollama.com) instance. An authorized engagement is modeled as a **Mission** (scope,
out-of-scope, rules of engagement) that runs through a factory pipeline - Scope → Recon → Asset
Discovery → Enumeration → Analysis → Vulnerability Discovery → Validation → Evidence → Report →
Human Review - driven by purpose-built agents, real tool execution on a scanning host gated behind human confirmation (switchable per tool),
and a Factory Director that reads a mission's scope/assets/findings and advances that pipeline on
its own between approvals. Two main workspaces, no shared root `package.json`: `backend/` (Express +
TypeScript, ESM) and `frontend/` (React + TypeScript + Vite), plus `mcp-servers/rag/` and
`mcp-servers/tools/` - Python MCP servers for the knowledge base (optional) and for running every tool on
a scanning host (required for any tool run - there is no local executor), each with its own venv and tests (`.venv/bin/python -m pytest`; see
its README). No accounts, no external database, no cloud storage - everything is local by design.

Read `DEVELOPMENT.md` before making non-trivial changes. It describes how the system works now and why
(the safety model, the orchestrator's loop guards, persistence, the conventions), which isn't obvious
from the code alone. `TODO.md` lists open work only. How everything got here (build notes, audits,
live runs, old plans) is in `docs/history/`, kept as written and not updated. Its `README.md` maps every
old section heading ("Nav simplification", "Security scanners", ...) to the file that now holds it.

## Commands

Run from the relevant workspace directory (`backend/` or `frontend/`), not the repo root - there
is no root `package.json`.

```bash
# One-time setup
cd backend && cp .env.example .env && npm install
cd frontend && npm install

# Run both dev servers together (kills stale instances first, requires Ollama already running).
# It prints the link to open (http://localhost:5173/#token=...); curl needs
# -H "X-8Rack-Token: $(cat backend/data/api-token)"
./start.sh

# Or run them separately
cd backend && npm run dev     # tsx watch src/index.ts   -> http://localhost:3001
cd frontend && npm run dev    # vite                     -> http://localhost:5173 (frontend proxies /api/* to backend)

# Backend
cd backend && npm run typecheck   # tsc --noEmit
cd backend && npm run build       # tsc -> dist/
cd backend && npm start           # node dist/index.js (run build first)
cd backend && npm run compliance  # tool-call compliance harness against local Ollama (see DEVELOPMENT.md "Testing")

# Frontend
cd frontend && npx tsc -b         # typecheck (no separate `typecheck` script)
cd frontend && npm run lint       # oxlint
cd frontend && npm run build      # tsc -b && vite build
```

Automated tests exist on both sides: `cd backend && npm test` (Vitest, service-level unit tests)
and `cd frontend && npm test` (Vitest + React Testing Library), and CI (`.github/workflows/ci.yml`)
runs them, the typechecks, lint, the frontend build and both MCP servers' pytest suites on every PR. Verification for a given change is
still routinely rounded out with manual `curl` against the backend and browser automation against
the frontend, and by running a throwaway mission against a local target - see `DEVELOPMENT.md`'s
"Testing" section.

Ollama must be running separately (`ollama serve`, default `http://localhost:11434`) - this
project only wraps it, it doesn't manage its lifecycle.

## Architecture

The frontend never talks to Ollama directly - everything goes through the backend, which just
calls `/api/*` and stays unaware of Ollama's existence. Every route/feature below is fully built
(not a placeholder) unless explicitly marked otherwise. `DEVELOPMENT.md` has the design and its reasoning for each area,
and this section is just the map.

```
backend/src/
├── config/env.ts      PORT, HOST (default 127.0.0.1 - no auth on this app, see below),
│                       OLLAMA_BASE_URL, CORS_ORIGIN, WORKSPACE_ROOT, orchestrator loop-prevention
│                       caps, EMBEDDING_MODEL, OLLAMA_NUM_CTX, NVD_API_KEY, MCP_SERVERS, MCP_RAG_SERVER, MCP_TOOL_TIMEOUT_MS (all from
│                       .env; each MCP server's token comes from its own MCP_TOKEN_<ID>)
├── app.ts              createApp() - every middleware and router, no listening; index.ts listens
│                       and hydrates, and the route tests (routes/*.routes.test.ts, via
│                       test-utils/httpHarness.ts) run against it
├── routes/             one file per concern: models, chat, agents, tools, orchestrator (read-only),
│                       missions, assets, workOrders, findings, rag, scanners, reports, mcp, setup
│                       (first-run checklist); validate.ts has the shared isOneOf/isStringArray checks
├── services/           the real logic - see the list below
├── middleware/         errorHandler.ts - maps every domain Error subclass (services/errors.ts) to
│                       an HTTP status + JSON body; every route's catch/next(err) funnels here.
│                       hostCheck/originCheck block DNS rebinding and cross-site POSTs (no accounts on
│                       this app); requireApiToken refuses any /api request without X-8Rack-Token
│                       (services/apiToken.ts, backend/data/api-token); requireMission 404s writes to
│                       a mission that doesn't exist
├── types/              domain types - Agent, OllamaModel, ChatRequest/ChatResponseChunk, ExecutionRecord,
│                       Finding, Mission, Asset, WorkOrder, MissionEvent, ScanProfile/ScanRun,
│                       Report, RagSearchResult. Enum vocabularies are `as const` arrays here
│                       (FINDING_TYPES, ASSET_STATUSES, MISSION_STATUSES, ...) with the type derived
│                       from them - validate against those, don't copy the list. The frontend
│                       mirrors them; frontend/src/types/backendMirror.test.ts catches drift
├── extensions/         scannerRegistry.ts (holds the built-in Scan Profiles)
├── scanners/builtins.ts     the 4 built-in Scan Profiles (fixed chains of tool-server tools, named by
│                       their name on the server - Quick Recon, Subdomain Discovery, Web App Scan,
│                       Full Port Scan)
└── parsers/            one parser per recon tool (nmap/httpx/ffuf/katana/nuclei/subfinder/dig/
                        whois), turning raw tool output into structured Findings
```

Key files under `backend/src/services/`:

| File | Owns |
| --- | --- |
| `ollama.ts` | The only place that talks to Ollama's REST API - chat streaming, embeddings, native tool-calling (`streamChatWithTools`) |
| `agentManager.ts` / `chatService.ts` | Loads `backend/data/agents/*.json`, assembles a chat request from an agent's config. `agentManager.ts` caches the list after first load - a direct file edit needs `POST /api/agents/reload` (or a create/update/delete through the API) to take effect, it is *not* re-read on every request |
| `toolManager.ts` | Human-confirmation-gated tool runs on the tool server (`runMcpRecord`), scope-checked, per-mission execution history. The tools themselves are listed and switched in `mcpClient.ts` |
| `orchestrator.ts` + `orchestrator/` | The autonomous tool-calling loop. Every Work Order runs on it underneath; its HTTP routes are read-only (tasks are started, guided and cancelled through their work order). Persists a task after every step. `orchestrator.ts` is the task lifecycle and dispatch; `orchestrator/` holds the reply parser (`toolRequestParser.ts`), the tools preamble (`toolsPreamble.ts`), the loop guards (`loopGuards.ts`) and one file per pseudo-tool (`pseudoTools/`). `orchestrator.ts` re-exports what other modules use |
| `statusLifecycle.ts` | The status rules executions, tasks, work orders and scan runs share: `moveTo` refuses to move a record out of a final status (the first settle wins), `recoverInterrupted` settles what a restart left "running". Set those statuses through it |
| `contextBudget.ts` | Fits what each agent call sends into `num_ctx`: shortens older tool results (oldest first) when the transcript would overflow, calibrated from Ollama's `prompt_eval_count`. Used by `chatService.ts` |
| `missionManager.ts` / `missionStore.ts` | The mission-scoping primitive everything else below is keyed on - see "Missions" below |
| `assetManager.ts` | The Asset Inventory - a real, deduplicated store (`upsertAsset`) of everything discovered about a mission, with a parent/child relationship tree |
| `workOrderManager.ts` | Security Work Orders - a trackable unit of agent work backed 1:1 by a real `OrchestratorTask` |
| `factoryDirector.ts` | The Factory Director - reads a mission's scope/assets/findings/work orders and deterministically seeds/starts Work Orders, auto-chaining through everything that doesn't need human approval. Also resumes paused orders whose execution a human has settled. Not a background timer: started through `missionRunner.ts`. `previewAdvance` says what the next advance would do without doing it |
| `missionRunner.ts` / `missionEvents.ts` | A mission's factory run, owned by the server: one per mission (409 on a second), started by `POST /factory/advance` (returns at once), stopped by `/factory/stop`, resumed by itself when a tool run a waiting order depends on settles. `missionEvents.ts` is the pub/sub behind `GET /api/missions/:id/events`; `missionStore.writeMissionJson` publishes a `changed` event on every write |
| `activityLog.ts` | The Mission Activity Timeline - an explicit, named-event append-only log (`logActivity`), not derived from executions/tasks |
| `findingsManager.ts` / `cveLookup.ts` | The Findings Engine (parses tool output into structured, deduplicated findings) + on-demand NVD CVE correlation. Also owns the `validate_finding`-driven Finding Validation transition (`validateFinding`) |
| `knowledgeBase.ts` | The one entry point for the knowledge base (Orchestrator's `search_knowledge_base`, `/api/rag/*`, startup) - routes to the RAG MCP server named by `MCP_RAG_SERVER`, or to `ragIndex.ts` when unset. No fallback to the local index when the server is down |
| `ragIndex.ts` | The built-in knowledge-base indexer/search over `WORKSPACE_ROOT` - only reached through `knowledgeBase.ts` |
| `mcpClient.ts` | 8Rack as an MCP client - connects to the servers in `MCP_SERVERS`, lists their tools (Tools → MCP servers), `callTool` for `knowledgeBase.ts`, and a registry of agent-callable tools (`<server>.<tool>`) with a persisted enable switch (discovered tools start disabled) and approval switch (`requiresApproval`; defaults from `toolProfiles.ts`), both in `backend/data/mcp/tool-overrides.json`. `callMcpTool` is reached only through `toolManager.ts#runMcpRecord`, behind the scope checks and, when the tool asks first, a human's approval. See "Knowledge base and MCP" in `DEVELOPMENT.md` |
| `toolProfiles.ts` | What 8Rack believes about each tool-server tool, by name: approval default, workspace or network, host arguments, stdin, reusable runs, same-task fetch, install hint. Every name-based decision reads it; a test checks it against the tool server's catalog (`docs/adr/001-tool-profiles.md`) |
| `missionAttention.ts` | Everything on a mission waiting on a human (`GET /api/missions/:id/attention`): tool approvals with tool description/targets/agent text/source address, running tools with their output so far, orders needing a note, failed orders not yet retried. Feeds the dashboard's Needs-you queue |
| `setupCheck.ts` | The first-run checklist (`GET /api/setup`): Ollama reachable, each enabled agent's model and the embedding model pulled, which recon tools are missing (with install commands) |
| `scanRunner.ts` | Scan Profiles - deterministic (non-agent) chained tool runs |
| `scanProfileStore.ts` | Custom Scan Profiles a human composes (network tools only, `{target}` in every step), saved in `backend/data/scanners/custom-profiles.json` |
| `findingEvidence.ts` | Screenshots on findings: image type from the bytes, files in `missions/<id>/evidence/` |
| `missionExport.ts` / `zipWriter.ts` | `GET /api/missions/:id/export`: the mission's folder plus reports as one zip |
| `reportManager.ts` / `reportEvidence.ts` | Report generation - one Report Writer agent call over a set of selected findings, tracked through a `status` field (`draft/ai_generated/human_review/ready/submitted`). The agent writes only the summary, impact and remediation; evidence and reproduction are built from recorded executions, and anything else on a finding is labelled unverified |

```
backend/data/
├── agents/*.json          One file per agent (name, model, temperature, systemPrompt, description,
│                           optional execTools[]).
├── missions/<id>/*.json   Per-mission history (mission.json, executions/tasks/findings/scans/
│                           reports/assets/workorders/activity.json), write-through on every
│                           mutation; each finished tool run's output is in
│                           execution-output/<executionId>.json, not executions.json.
│                           Gitignored - may contain sensitive target/scope info.
└── rag/index.json         The RAG knowledge-base index. Gitignored.
```

```
frontend/src/
├── components/         One top-level component per nav view - FactoryDashboard (+FactoryPipeline/
│                        NeedsYouQueue/SetupChecklist), AssetsView, WorkOrdersView, FindingsView (+FindingDetails/
│                        FindingsTable), ReportsView, AgentsView, ToolsView (tabs: ScannerPanel/
│                        ExecutionHistoryPanel/KnowledgeBasePanel/McpServersPanel). MissionSwitcher +
│                        MissionEditor are the only mission picker/editor. components/layout/
│                        (AppShell, Sidebar, TopBar) and components/ui/ (GlassPanel, Button, Sheet,
│                        StatusPill, Notice, EmptyState, ...) are the shared primitives every view is
│                        built from. See "UI cleanup" in docs/history for what was cut and why. There
│                        is no Chat/Workbench/Plans surface any more - see "Nav simplification" in
│                        docs/history for why (Work Orders replaced Workbench's freestanding
│                        agent-run-a-tool UI, the Factory Director replaced hand-authored Plans,
│                        and plain no-mission Chat never fit the mission model).
├── hooks/               One hook per domain - useModels, useAgents, useTools, useMissions,
│                        useAssets, useWorkOrders, useFindings, useScans, useReports, useActivity,
│                        useRag, useTheme - each owns its own fetching/state; App.tsx composes
│                        them. Plus useSelectedMission (the one current mission, in localStorage)
│                        and useRefreshOnActivate (re-fetch when a kept-mounted view is shown again).
├── services/            One `*Api.ts` file per domain, all built on `services/httpClient.ts`
│                        (`apiFetch`/`readNdjsonStream`/`throwForErrorResponse` - the shared
│                        NDJSON-stream-reading and error-unwrapping logic every domain reuses).
│                        `orchestratorApi.ts` is trimmed to just `fetchTask` - the one read-only
│                        task lookup WorkOrdersView's "Inspect" still needs; task creation/resume/
│                        cancel/guidance only happen server-side now.
└── types/               Mirrors of the backend types.
```

### Streaming protocol

`POST /api/chat` streams newline-delimited JSON (`application/x-ndjson`), not Server-Sent Events -
SSE's `EventSource` can't send a POST body, and NDJSON is what Ollama's own `/api/chat` speaks, so
the backend mostly forwards lines through. The frontend reads the response body with
`ReadableStream` + `TextDecoder`, splitting on `\n`. Every other long-running route in this app
(scan runs, report generation, and the mission event stream
`GET /api/missions/:id/events`) follows the same NDJSON convention - see `backend/src/routes/streamUtils.ts` (`streamNdjson`/`startNdjson`)
and `frontend/src/services/httpClient.ts#readNdjsonStream`, reused rather than reinvented per route.

### Cancellation

Chat/task request cancellation on the backend must be detected via `res.on('close')`, **not**
`req.on('close')` - `req.on('close')` fires as soon as Express finishes reading the request body
(effectively immediately), not on client disconnect, which silently aborted every request during
development. `res.on('close')` only fires on premature connection termination, which is what
"cancelled" actually means. See `backend/src/routes/streamUtils.ts#abortOnClientDisconnect`.

### Agents

Agent configs live in `backend/data/agents/*.json` (one file per agent - name, model, temperature,
systemPrompt, description, optional `execTools[]`). Editing a file directly does **not**
take effect until `POST /api/agents/reload` is hit (or the file is saved through
`AgentEditor.tsx`, which calls create/update, both of which reload internally) - `agentManager.ts`
caches the loaded list after first read, it is not re-read fresh on every request.
`Agent.execTools?: string[]` is an allowlist of tool-server tool ids (`tools.nmap`), enforced
in `orchestrator.ts` both in the tools preamble shown to the model and again at request time. Agents are created and edited from
the Agents view - there is no chat-session concept any more for an agent selection to open instead.

### Tool calling

Agents call tools through one mechanism: the Orchestrator's plain-text tool-request convention
(`services/orchestrator/toolsPreamble.ts#buildToolsPreamble`, `orchestrator/toolRequestParser.ts#parseToolRequest`, `Agent.execTools`). The model
writes `{"tool": "...", "arguments": [...]}` in its reply; the Orchestrator parses it and drives
real tools - the enabled tools on the tool server (`mcp-servers/tools/`), by their `<server>.<tool>` id,
run through `toolManager.ts`'s approval and scope checks - *and* the pseudo-tools that record
structured data instead of executing anything (`create_finding`, `upsert_asset`, `validate_finding` -
no confirmation, for exactly that reason). A reply with several calls runs them in order
(`OrchestratorTask.queuedToolCalls`). A tool whose approval switch is off (Tools → MCP servers; passive
lookups default to off) runs without a human approving it - see "Safety model" in `DEVELOPMENT.md`.
The local tool executor (spawning processes on this machine) was removed on 2026-12-05. An exact repeat of a request the human
rejected is refused without a new approval; a second repeat pauses the task for a note.

Ollama's native `tool_calls` path (`streamChatWithTools`, `extensions/toolRegistry.ts`,
`Agent.tools`) was removed on 2026-11-21 (review Phase 4): no agent used it, and nothing was registered.
The loop guards and the context budget are described in `DEVELOPMENT.md`'s "The orchestrator (one agent's tool loop)".

### Missions

Nearly everything mission-scoped (tool execution history, Orchestrator tasks,
findings, scan runs, reports, assets, work orders, activity events) is keyed by a `missionId` and
persisted to `backend/data/missions/<id>/*.json` via `services/missionStore.ts`, hydrated back into
each service's in-memory `Map` at startup. `missionStore.ts#missionDir(id)` is the one real
chokepoint every one of those files' paths funnels through - it rejects anything that isn't
UUID-shaped before ever building a path (the fix for a real path-traversal finding; see "Fixed:
projectId path-traversal" in docs/history - the finding predates the rename but the fix and its
reasoning are unchanged) - if you add a new mission-scoped store, route it through
`readMissionJson`/`writeMissionJson` (or `writeMissionRecord`/`readMissionRecord` for one file per
record, as tool output does), not a hand-rolled path.

There is one current mission, owned by `App.tsx` (`useSelectedMission`, remembered in `localStorage`)
and picked in the sidebar's `MissionSwitcher`; every mission-scoped view receives it as a `mission`
prop. This reverses the earlier per-view `MissionPanel` pattern (see "UI cleanup" in docs/history for
why). App.tsx keeps one event stream open for the selected mission
(`useMissionEventStream`); each mission-scoped hook re-reads when its store changes
(`useRefreshOnChange`), and the dashboard shows the server's run state (`useMissionLive`). A run keeps
going when you switch missions or close the tab - see "Runs, events and attention" in `DEVELOPMENT.md`.

### Settings

There is no settings surface. Every agent's sampling settings come from its own
`backend/data/agents/*.json` file, and server settings from `backend/.env`. The old Settings panel
configured manual Chat, and was removed with it (2026-09-20).
