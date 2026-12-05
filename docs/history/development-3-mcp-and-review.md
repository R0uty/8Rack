> Archived 2026-11-21 from DEVELOPMENT.md (lines 3595-end). A record of what was built and why at the time; it is not kept
> current. For the current design see DEVELOPMENT.md; for open work see TODO.md.

# 8Rack - Development notes, part 3: MCP and the 2026-11 review

## Planned: MCP servers as the tool and RAG providers (design, 2026-11-08)

Not built yet - this is the agreed direction and the reasoning behind it. The steps are in TODO.md under
the same heading.

**Goal.** The model stays on this machine (Ollama, through `ollama.ts`, unchanged). Recon tools and the
knowledge base move behind MCP servers, and 8Rack becomes their MCP client. MCP sits between the
Orchestrator and tool execution, not between 8Rack and Ollama.

**Why.** Today every ExecTool is an OS process on the same machine as 8Rack, confined only by
argument checks against `WORKSPACE_ROOT` - and `curl`'s own description admits a flag can embed an output
path that passes that check. A tool server in its own container or VM is a much stronger boundary than a
path check, and it doesn't have to be this machine: a dedicated scanning host fits a bug bounty tool. It
also gives a real plugin boundary (tools in any language, existing MCP servers) where today there's only
the unbuilt `extensions/toolRegistry.ts` / `types/tool.ts`.

### What stays in 8Rack

MCP's model is "the model asks, the server runs it". 8Rack's is "the model asks, a human approves, then
it runs". So every decision stays in the backend, and servers only execute:

- **The approval gate.** `requestExecution` (`toolManager.ts`) creates a `pending_confirmation` record and
  the Orchestrator pauses at `waiting_confirmation` until a human confirms. That flow wraps the MCP call:
  model asks, record created, human approves, *then* the client calls the server. MCP has no "ask a human
  first" of its own to rely on.
- **Scope.** `checkExecutionScope` runs at request time and again at confirm time. It reads the
  arguments, so it works the same whoever executes them.
- **Enabled/disabled tools** (the Tool Registry overrides) apply to MCP tools too.
- **Findings, assets, history and activity.** `ingestExecution` and the per-mission execution log wrap a
  run, so they wrap an MCP result the same way. The parsers need raw output, so the tool server must
  return stdout, stderr and exit code, not a summary.
- **All six pseudo-tools.** `create_finding`, `upsert_asset`, `validate_finding`, `query_findings` and
  `lookup_cves` read or write 8Rack's own records, so they stay in-process. `search_knowledge_base` is the
  exception: it becomes a call to the RAG server.

### What changes

- **New `services/mcpClient.ts`:** connects the servers listed in config, discovers their tools, and
  merges them into the catalog the Orchestrator's preamble is built from. Uses the official TypeScript
  MCP SDK (a new dependency).
- **Orchestrator:** keeps the current plain-text `{"tool": ..., "arguments": [...]}` convention at first.
  Only what happens after parsing changes - dispatch to the MCP client instead of `toolExecutor.ts`.
  Switching to Ollama's native tool-calling is a separate, later decision; it trades a parser 8Rack
  controls for the model's own tool-call reliability.
- **Argument checks split.** `validateArguments` checks paths against *this* machine's workspace. On a
  remote server those paths mean nothing here, so path containment moves to the server, which owns its own
  filesystem. Checks that don't depend on a filesystem (types, allowed flags, scope) stay here.
- **"Is this tool installed"** (`resolveToolExecutable`) becomes "does a connected server offer it".
- **Live output.** The confirm route streams stdout chunks today. MCP's progress notifications aren't a
  stdout stream, so live output in the Execution Console may be coarser over MCP until a server sends
  output as progress messages.
- **Cancellation** maps to MCP's cancel notification; the server is then responsible for killing the
  process group, as `toolExecutor.ts` does now.

### Trust

- **Server output is untrusted** - it already is (tool output is target-controlled). So are a server's
  tool names and descriptions, which the model reads in the preamble. Only connect servers named in
  config, and show newly discovered tools in the Tool Registry disabled until a human turns them on.
- **Remote transport needs auth.** stdio has none to configure; streamable HTTP to another host must be
  authenticated, or anyone who can reach that port can run scans.

### RAG specifics

`ragIndex.ts` indexes `WORKSPACE_ROOT` and embeds through Ollama. A RAG server elsewhere needs the files
to be there too, and needs its own way to embed - either its own embedding model or a call back to this
machine's Ollama. Reindex and status (`/api/rag/*`, the Knowledge Base panel) become calls to that server.

### Decided: HTTP to a separate scanning host (2026-11-08)

The tool server runs on its own host and 8Rack reaches it over streamable HTTP. What that commits to:

- **Auth and TLS are required.** The server runs whatever an approved request names, so anyone who can
  reach it unauthenticated can run scans. HTTPS, plus a bearer token checked on every request; the server
  listens only on the interface 8Rack reaches it through. Server URL and token are new `.env` settings,
  never in the repo or the UI. 8Rack's own `HOST`/`hostCheck` rules are unaffected - 8Rack is the client
  here, making outbound calls.
- **The approval gate is only as strong as the token.** The server can't tell an approved request from an
  unapproved one; it trusts 8Rack to only call after a human confirms. Anyone else holding the token
  bypasses approval entirely. Treat the token like a credential for the scanning host.
- **Scans come from a different IP.** Targets see the scanning host's address, not this machine's. Some
  programs require registered source IPs, so the mission should record which address it scans from, and
  the approval prompt should show it.
- **The connection can drop.** An unreachable server shows as offline and requests fail fast with a clear
  error. A run in progress when the connection drops is marked failed rather than left running, and the
  server kills its process group when the client goes away, as `toolExecutor.ts` does on cancel today.
- **Tool output crosses the network.** It's target data, possibly sensitive, so HTTPS matters for it as
  much as for the token.

### Decided: Python for the MCP servers (2026-11-08)

Both servers - RAG and tools - are written in Python, with the official Python MCP SDK. The client stays
TypeScript in the backend; MCP doesn't care which language either side uses.

- **Why Python.** Security tooling and custom recon tools are mostly Python, and so is the embedding and
  vector-search ecosystem. Neither server does heavy work itself (nmap or the embedding model does), so
  Rust's speed wouldn't show. Rust's main draw was a single binary to deploy on the scanning host; not
  worth a smaller MCP ecosystem and slower changes. TypeScript would have reused the most existing code,
  and that's the cost of this choice: step 3 becomes a reimplementation rather than a move.
- **Layout.** In this repo, under `mcp-servers/` - `mcp-servers/rag/` and `mcp-servers/tools/`, each its
  own Python project with its own tests, deployed from there. The repo goes from two workspaces to
  three.
- **The tool server reimplements what `toolExecutor.ts` does**: run each tool with an argument list and
  never a shell, bound it by a timeout and an output limit, and kill the whole process group on cancel or
  disconnect. `toolExecutor.ts` and `tools/exec/builtins.ts` are the reference until step 4 removes them,
  and step 4's side-by-side run is what shows the two behave the same.
- **Tool definitions move to Python, so the per-tool checks move with them.** That opens one question
  for step 3: the scope check uses the tool id today - tools in `LOCAL_ONLY_TOOL_IDS` skip it, and a
  command with no identifiable target is refused. MCP tools must default to being scope-checked. A tool
  with no target is exempted in 8Rack's own config, never on the server's word, since the server's tool
  descriptions are untrusted.
- **RAG embedding** - decided right after this; see the next section.

### Decided: the RAG server embeds through local Ollama (2026-11-08)

The RAG server calls this machine's Ollama for embeddings rather than running its own model. That keeps
one place where models live and keeps today's `EMBEDDING_MODEL` (`nomic-embed-text`).

**So the RAG server runs on this machine, not on the scanning host.** Ollama has no authentication and
listens on localhost only by default. A RAG server elsewhere could only reach it if Ollama listened on the
network, and then anyone who can reach that port could use Ollama's whole API - not just embeddings, but
pulling, creating and deleting models. Keeping the RAG server here avoids that entirely, and it also
settles where the indexed files live: `WORKSPACE_ROOT` is on this machine already.

- The RAG server listens on 127.0.0.1 only, and 8Rack reaches it over plain http, which the client
  already accepts for localhost and nowhere else.
- It still requires a bearer token (`MCP_TOKEN_RAG`). On localhost that's what stops other programs on
  the machine, or a web page in a browser, from using it.
- Only the tool server goes on the scanning host. The two servers no longer share a location, which is
  fine: 8Rack treats each server in `MCP_SERVERS` separately.
- The index is rebuilt by the new server rather than carried over from `backend/data/rag/index.json`.
  The model is the same, so old vectors would still compare correctly, but the index format is the
  server's own and reindexing a workspace is cheap.

If the RAG server ever does need to run elsewhere, Ollama would need a proxy in front of it that requires
a token and allows only the embedding endpoint, with a firewall rule limiting it to that host. Not
planned.

### Order

RAG first: it needs no approval, so it proves the client, config and discovery with the least risk. Then
the tool server, running beside the local executor behind a setting so both can be compared on the same
mission. The local executor is removed only after a full mission run matches.

## MCP client (step 1, 2026-11-08)

Step 1 of "Planned: MCP servers as the tool and RAG providers" above. 8Rack can now connect to MCP
servers and list their tools. **Nothing calls an MCP tool yet** - agents don't see them, and the Tools
page says so.

- **Config** (`.env`): `MCP_SERVERS` is comma-separated `id=url` entries, and each server's token is in
  its own `MCP_TOKEN_<ID>`. A token never goes in the URL - an entry with credentials in its URL is
  rejected, since URLs are shown in the UI and logs. https is required, except http to localhost, so a
  local test server doesn't need a certificate. A bad entry shows as `misconfigured` with the reason
  instead of failing the backend or the other servers.
- **`services/mcpClient.ts`** uses the official TypeScript SDK (`@modelcontextprotocol/sdk` 1.32.2, the
  backend's first runtime dependency beyond Express/cors/dotenv) over streamable HTTP. Each check
  connects, lists tools (following pagination) and disconnects. Nothing needs a held connection yet,
  and this way a server that restarts needs no reconnect logic - revisit when tools are called.
  - The token is sent as a bearer header. Redirects are only followed within the same origin (the SDK
    default, set explicitly), so a redirect can't carry the token to another host.
  - Each request is bounded by `MCP_REQUEST_TIMEOUT_MS` (default 10s).
  - Errors are reported by what to fix: a 401/403 names the `MCP_TOKEN_<ID>` variable, an unreachable
    host gives the network error code, a silent server gives the timeout. The token never appears in
    any response or log.
  - Tool names and descriptions are untrusted (they'll be shown to the model later). Only names
    matching `[A-Za-z0-9_.-]{1,64}` are kept, duplicates are dropped, there's a cap of 200 per server,
    and descriptions are cut at 1000 characters. The count of skipped tools is shown.
  - Concurrent checks share one round of connections.
- **Startup** checks every configured server in the background (not awaited) and logs one line, e.g.
  `MCP: tools online (2 tool(s)); rag misconfigured: MCP_TOKEN_RAG is not set`.
- **API:** `GET /api/mcp/servers` (last result, or `checking` before the first check finishes) and
  `POST /api/mcp/servers/refresh`.
- **Frontend:** a read-only "MCP servers" tab on the Tools page (`McpServersPanel`, `useMcpServers`,
  `mcpApi.ts`) with each server's state, its error, and its tools. If a server is still `checking` when
  the page loads, the hook asks for a check, which joins the one already running.

Moved out of step 1, because neither does anything until agents can call an MCP tool: adding MCP tools to
the Orchestrator's catalog, and the enable switch. Both went to step 2 first, then on to step 3 - see
"RAG server (step 2)" below for why. `extensions/toolRegistry.ts`
/ `types/tool.ts` were considered as the adapter and rejected: their `execute()` runs a tool directly, with
no approval step.

Tests: `mcpClient.test.ts` (13) runs a real MCP server from the same SDK on a local port that checks the
token - discovery, a wrong token, an unreachable server, a server that never answers, unsafe tool names,
config parsing. Frontend: `McpServersPanel.test.tsx` (5) and `useMcpServers.test.ts` (4). Verified live:
the backend started with a throwaway local MCP server and a second entry missing its token. The tab showed
one online with 2 tools (a third, with an unsafe name, skipped) and one misconfigured. After the test server
was stopped, "Check again" showed `Can't reach the server (ECONNREFUSED)`. The tab fits at phone width with
no console errors. Not verified: a real remote host over https - no scanning host exists yet.

## RAG server (step 2, 2026-11-08)

Step 2 of "Planned: MCP servers as the tool and RAG providers". The knowledge base can now be served by an
MCP server, `mcp-servers/rag/`, the first Python code in the repo. With `MCP_RAG_SERVER` unset nothing
changes: the built-in index in `ragIndex.ts` is still used.

**Plan change.** Step 2 was going to bring the enable switch and add MCP tools to the Orchestrator's
catalog. It doesn't: agents keep the existing `search_knowledge_base` pseudo-tool, and 8Rack calls the
server's `search` behind it. So no server tool name or description ever reaches the model, and nothing
needs enabling. Both items move to step 3, where agents first call a server's tools by name - and where
the approval gate they need already lives.

### The server (`mcp-servers/rag/`)

- Python, official MCP SDK (`mcp` 2.3.0, pinned), served by uvicorn over streamable HTTP in stateless
  JSON mode. Three tools, each with structured output: `search(query, top_k=5)` → `{results: [...]}`,
  `reindex()` → status, `status()` → status. The shapes match the backend's `RagSearchResult` and
  `RagIndexStatus`, camelCase included, so 8Rack passes them through after validating them.
- **Always 127.0.0.1** - the host isn't configurable. The SDK's DNS-rebinding protection (Host/Origin
  allowlist for 127.0.0.1, localhost and [::1]) is on. Every HTTP request needs
  `Authorization: Bearer <RAG_MCP_TOKEN>`, compared in constant time; the token must be at least 16
  characters or the server won't start.
- **Index** (`rag_server/index.py`) is a port of `ragIndex.ts` with the same rules: 50-line chunks with 5
  lines of overlap, the same skip list, size caps, `pdftotext` for PDFs (argument list, no shell),
  null-byte binary detection. Hidden entries and symlinks are skipped, so nothing outside the workspace
  is followed. It never walks into its own index folder or 8Rack's `backend/data`. Reindex holds a lock
  (a second one is refused, not queued), times out after 5 minutes, writes the index atomically
  (temp file + rename) and swaps it in only on success, so a failed reindex keeps the previous index.
- **Embeddings** come from local Ollama's `/api/embed` (decided above). A missing model says
  `Run: ollama pull <model>`; an unreachable Ollama says so with its URL. Errors reach 8Rack as tool
  errors.
- Settings come from the environment or `mcp-servers/rag/.env` (see its `.env.example`); the environment
  wins.

### The backend

- **`mcpClient.ts#callTool(serverId, name, args, timeout)`** - connect, call, close, like the tool listing.
  It returns the tool's structured result. Every failure is an `McpRequestError` naming the server:
  not in `MCP_SERVERS`, misconfigured, unreachable, token rejected (names `MCP_TOKEN_<ID>`, never shows
  the token), timed out, a tool error (its text, truncated) or no structured result. `errorHandler`
  maps it to 502 `MCP_REQUEST_FAILED`.
- **`services/knowledgeBase.ts`** is the one place that decides local index vs. server; the
  Orchestrator, `routes/rag.ts` and startup all call it instead of `ragIndex.ts`.
  - Server answers are validated field by field; a malformed answer is an error, not passed on.
    Results are capped at the requested `top_k` (max 20) and each text at 20,000 characters.
  - `getStatus()` stays synchronous because the Orchestrator builds every tool list from it. For the
    server it returns the last status the server sent, kept from startup, each status request and each
    reindex. Until the server first answers, the status is "not indexed", so agents aren't offered
    `search_knowledge_base`.
  - Reindex gets 6 minutes - longer than the server's own 5-minute limit, so the server's clearer
    timeout message arrives first.
  - **No fallback.** If the server is configured but down, status and reindex return 502 and an
    agent's search fails with the reason. Silently searching a different (local, possibly stale) index
    would hide the problem.
- `GET /api/rag/status` now asks the server each time (it was a synchronous read). The local index is
  only loaded at startup when no server is configured.
- `MCP_SERVERS` entries now say which one is the knowledge base (`knowledgeBase: true`).

### Frontend

The Knowledge Base tab says where the index lives ("Served by MCP server rag" or "Local index on this
machine"); server errors show above it. The MCP servers tab tags the knowledge-base server, and its
note now says agents reach that server's search through `search_knowledge_base` only.

### Tests and verification

Python: 29 (`tests/` - chunking, the walk's skip rules incl. symlinks and excluded folders, reindex
locking/atomicity/failure, reload after restart, config errors, tool errors, the token middleware).
Backend: `knowledgeBase.test.ts` (12) against a real SDK server on a local port - local mode, status
caching, reindex, search arguments, the `top_k` cap, malformed answers, tool errors, a wrong token, an
unconfigured or misconfigured server, no fallback when down; plus the 502 mapping. Frontend:
`KnowledgeBasePanel.test.tsx` (3) and a knowledge-base tag test in `McpServersPanel.test.tsx`.

Verified live with the real Python server and the TypeScript client (SDK 1.32.2 against Python 2.3.0 -
they agree on the protocol). No embedding model is pulled on this machine, so Ollama's `/api/embed` was
stood in for by a small local script. Startup logged the server online with 3 tools; reindex and status
through `/api/rag/*` returned the server's status; a search ranked the right file first; an empty query
and a wrong token came back as clear errors. In the UI both tabs showed the server. With the server
stopped, Reindex showed `Can't reach the server (ECONNREFUSED)` and `/api/rag/status` returned 502. Not
verified: real embeddings from `nomic-embed-text`, and an agent calling `search_knowledge_base` against
the server during a mission (the Orchestrator path is covered by its existing tests with the module
mocked). Both were then checked - see below.

### Real embeddings and an agent (2026-11-08)

With `nomic-embed-text` pulled, the server indexed a scratch copy of `backend/src` (not the real
`WORKSPACE_ROOT`, which holds files that shouldn't be embedded for a test): 111 files, 472 chunks, about
16 seconds. Searches put the right file first - "how is the mission id checked before building a file
path" → `missionStore.ts` (in the top 3), "where are DNS rebinding attacks blocked" → `hostCheck.ts`,
"parse nmap XML output into findings" → `nmapParser.ts`.

In a throwaway mission with no targets ("KB test (local)"), the Code Assistant (`qwen2.5-coder:7b`) was
asked two code questions. Both times it called `search_knowledge_base`, the call went through 8Rack to the
MCP server, and the result held the right file first (`missionStore.ts`, `nmapParser.ts`). **Both times
its next reply was "I'm sorry, but I can't assist with that request."** The MCP path worked end to end,
but the agent didn't use what it found. The cause was the next section.

## Fixed: every agent call ran in a 2048-token context window (2026-11-08)

8Rack never set `num_ctx`, and this Ollama has no `OLLAMA_CONTEXT_LENGTH`, so every agent call got
Ollama's default of 2048 tokens. Ollama doesn't reject a longer prompt - it drops the beginning and
answers anyway. The Orchestrator's system prompt (agent prompt + tools preamble) is about 2000 tokens on
its own, so in practice **every Orchestrator call, in every mission, lost its system prompt and often the
task itself** as soon as there was any conversation. Found while chasing the refusal above: a logging
proxy in front of Ollama captured the request after the knowledge-base search - 6964 tokens, of which
Ollama read 2050 (`prompt_eval_count`). Replaying it with `num_ctx: 16384` gave the right answer;
removing the duplicated results from the tool message did not.

- **`OLLAMA_NUM_CTX`** (default 16384, `.env.example`) is sent as `num_ctx` on every agent call, in
  `chatService.ts#streamAgentChat`. A request's own `options.num_ctx` still wins. 16384 fits the
  Orchestrator's prompts with room for tool output; it's half of qwen2.5-coder's 32768 limit, and more
  costs more memory.
- **A warning** is logged when Ollama reports reading at least 95% of `num_ctx` in prompt tokens - the
  only sign it gives that it cut a prompt.

Tests: 4 in `chatService.test.ts` (sent by default, a request can override it, the warning fires at the
limit and stays quiet below it). Verified live: both knowledge-base questions from above, rerun with the
fix, got correct answers (`parsers/nmapParser.ts` exporting `parse`; `services/missionStore.ts`), every
captured request carried `num_ctx: 16384`, and no warning was logged.

Not re-checked: earlier live mission runs (the end-to-end mission, report generation) were all done
under the 2048-token window, so agent behaviour described for them may improve now.

## Phase 1 fixes (2026-11-20)

Phase 1 of `PLAN.md` (the 2026-11-09 review). Items 1.4 and 1.5 (an approved run dies with the tab
that approved it; the Approval Queue shows no live output or cancel) were left for Phase 2, which
replaces the request-bound run they depend on.

- **Mission ownership on id routes (1.3).** `routes/workOrders.ts`, `reports.ts` and `scanners.ts` each
  check, in a `router.param` handler, that the id in the path belongs to the `:missionId` in the path,
  and 404 otherwise. Before, any work order could be started or cancelled, and any report or scan read,
  changed or deleted, through any mission's URL.
- **Activity order (1.2).** `activityLog.ts#logActivity` makes `createdAt` strictly increasing, so events
  in the same millisecond (an order's "created" and "started" usually are) list in the order they
  happened. Already-stored events keep their old order.
- **Cancelled orders are logged (1.12)** as `work_order_cancelled`.
- **Directories without `mission.json` are skipped (1.13).** `missionStore.ts#listMissionIds` checks for
  it, so a directory left by a write to a mission that never existed (the local `00000000-…` one, with a
  pending approval in it) is no longer loaded.
- **Pseudo-tool results sent once (1.7).** `search_knowledge_base`, `query_findings`, `lookup_cves`,
  `create_finding`, `upsert_asset` and `validate_finding` used to send their records twice (`stdout`
  and an untruncated `parsedOutput`). They now send `stdout` only, through `truncateForTranscript`.
  `query_findings` lists each finding's id, value and status, and given a finding id returns that
  finding in full, evidence included - the validator's work order now tells it to do that, since the
  list alone lacks the evidence it was asked to judge.
- **`validate_finding` is the validator's only (1.8).** It's listed for, and accepted from,
  `VALIDATOR_AGENT_ID` (`vulnerability-validator`) only. A verdict stores `validationExecutionIds`: the
  completed real runs in that task. Empty means the agent judged without running anything, and
  FindingDetails shows that as "Unverified"; the tool description tells the validator so. A human status
  change clears the agent's verdict. The id is a constant, not an agent setting - a custom validator
  agent would need one.
- **Recon prompt and "no tool used" (1.9).** The recon agent's prompt ended "ask before running
  anything", and a question in prose ends the task as completed with nothing done. That sentence is
  replaced. A work order completed with zero tool calls gets `noOutcome`, shown as "no tool used".
- **Retries (1.10).** Retry sends `retryOf` (checked to be an order in the same mission). A retried
  order shows "retried", loses its Retry button, and isn't counted in the dashboard's failed banner.
- **Failure reason on the card (1.1).** A failed order shows `workOrder.result`. It was always
  recorded, just never displayed - Inspect said "No final response yet (failed)".
- **Approval Queue fetch (1.6).** `GET /api/tools/executions` takes `status`; the dashboard uses the new
  `usePendingExecutions` hook to fetch only pending approvals, instead of `useTools` (the tool list plus
  up to 200 records with full output). The History tab is unchanged.
- **Error boundary (1.11).** Each view in `App.tsx` sits in its own `ErrorBoundary`, reset on mission
  change, so one view's render error no longer blanks the app.
- **Privileged-command check (1.14).** The regex is now a word check: the command is split on
  whitespace and shell punctuation, URLs are skipped, and each word's last path segment is compared to
  the verb list. `curl https://host/su/` is no longer refused; `bin/sudo`, `$(sudo id)` and `true&&su`
  still are.

Tests: backend 632 (was 623), frontend 205 (was 196); both typechecks and oxlint clean. Verified live
against a fresh backend: cross-mission GET/start/cancel on a work order and GET on a report return 404,
a cross-mission `retryOf` returns 400, the `status` filter works, the orphan directory isn't loaded
(2 missions), and the Portify mission's failed order shows its reason ("model … is not available
locally"). Not seen live: the validator rules and the "no tool used" label on a real run, and the
unverified note on a real finding - tests only.

## Phase 2: server-owned factory runs (2026-11-20)

PLAN.md Phase 2. Before this, a factory run was one streaming `POST /factory/advance`: closing or
reloading the tab aborted the generation, two tabs could advance the same mission at once, the
dashboard froze until the request ended, a "blocked" reason vanished on reload, and approving a tool
tied its process to that HTTP request (items 1.4 and 1.5).

### Backend

- **`services/missionRunner.ts`** owns one run per mission. `startRun` (advance), `startWorkOrderRun`
  (Retry/Start), `guideWorkOrderRun` (a note for an order paused on a failed tool request) all start a
  run in the background and return its state; a second start while one is running throws
  `RunInProgressError` (409, `RUN_IN_PROGRESS`). `stopRun` aborts the generation; the order it was on goes
  back to pending (the existing `RequestCancelledError` path in `startWorkOrder`). A running tool isn't
  touched by Stop - it has its own Cancel.
- **Auto-resume.** `resumeAfterExecution(executionId)` runs after a tool run settles (confirm route,
  once the process ends) or is rejected. If a work order of that mission is waiting on that execution,
  it starts a run, or - if one is already going - sets `resumeRequested`, so the current run calls
  `advanceMission` once more before it stops (it may already be past the Director's waiting-order loop).
  The frontend no longer calls advance after an approval.
- **Run state** (`types/missionRun.ts`): `idle | running | waiting_approval | waiting_guidance | blocked`,
  with `workOrderId` and `reason`, derived from the Director's result (plus any order still parked on
  approval). Kept in memory only; after a backend restart it's `idle`.
- **`services/missionEvents.ts`**, a dependency-free pub/sub (so `missionStore` can import it).
  `writeMissionJson` and `missionManager.writeMissionMeta` publish `changed` with the file name minus
  `.json` (`work-orders`, `executions`, `findings`, `assets`, `activity`, `orchestrator-tasks`,
  `reports`, `scans`, `mission`), gathered over 150 ms per resource so a run recording hundreds of
  findings sends one event.
- **`factoryDirector.advanceMission`** gained an `onWorkOrder` callback, called before each order is
  started or resumed, so chunks carry the `workOrderId` that produced them.
- **Routes.** `POST /api/missions/:id/factory/advance` returns `{run}` at once; new
  `POST /:id/factory/stop`, `GET /:id/factory/run`, and `GET /:id/events` (NDJSON: the current
  `run_state` first, then `run_state`/`chunk`/`changed`/`execution_output`; a blank line every 25 s).
  `POST /api/tools/executions/:id/confirm` now answers `{execution}` once the process has started
  (`confirmExecution`'s new `onStarted` callback, fired past every check that can refuse it) and no
  longer cancels on disconnect; output goes out as `execution_output` events. Work order `/start`
  returns `{run, workOrder}`; new `POST .../workorders/:id/guidance {note}`. `GET /api/tools/executions`
  `status` takes a comma list. `DELETE /api/missions/:id` stops the run first.

### Frontend

- `services/missionEvents.ts` (client store: last run state, the current order's output tail, live
  tool output per execution, each capped at 20 000 chars) and `hooks/useMissionEvents.ts`:
  `useMissionEventStream` (App.tsx, one per selected mission, reconnects after 2 s and then sends a
  `changed: *` so every hook re-reads), `useRefreshOnChange` (added to useWorkOrders, useAssets,
  useFindings, useActivity, useReports, useScans, useTools, usePendingExecutions, and App for the
  mission list), and `useMissionLive`.
- **Dashboard.** Advance starts the server run; while it runs, the button is Stop and the panel shows
  which order is running ("agent - objective") and its output. The blocked reason comes from the run
  state, so it survives a reload and shows in every tab. `onAdvancingChange` and the mission switcher
  lock are gone (`disabled` kept optional on MissionSwitcher).
- **Approval Queue** fetches `pending_confirmation,running`; an approved run stays as a "Running" card
  with live output and Cancel.
- **Work Orders.** Guidance goes through the new work-order route (`orchestratorApi.ts` is back to
  `fetchTask` only); Inspect re-reads the task when the order's status changes.
- FindingsView no longer hides its table while a refresh is loading (it flickered on every event).

### Tests and verification

Backend 649 (was 632): `missionRunner.test.ts` (14: start/409/idle, chunk tagging, waiting states,
blocked reason, stop, failure, resume-after-execution in both cases, work-order start/guidance and
their refusals) and `missionEvents.test.ts` (3). Frontend 212 (was 205): `useMissionEvents.test.ts`
(4), the queue's running card, the dashboard's Stop/output/reason; tests built on the old streaming
calls were rewritten. Typechecks and oxlint clean.

Verified live with a throwaway mission (scope `127.0.0.1`, deleted afterwards): advance returned at
once and a second advance got 409; the event stream carried the run states, `changed` events and
chunks tagged with the work order. Approving `nmap` in the browser showed it as Running with live
output; reloading the page mid-scan did not kill it. When nmap finished, the run resumed by itself
(no advance pressed): the recon order completed, assets and findings appeared on the dashboard
without a refresh, the pipeline moved to Investigate, and the validator ran (it recorded a
`false_positive`). Reject resumed the run; Stop ended it with "Stopped. Advance again to continue."
and the interrupted validator order went back to pending. No backend errors logged.

Known gaps: output printed before a reload isn't replayed (the store is client-side); Retry and
guidance get a 409 while a run is going rather than queueing; run state is lost on a backend restart
(orders and tasks aren't - the next advance picks them up).

## Phase 3: UI and usability (2026-11-21)

PLAN.md Phase 3. Built on Phase 2's event stream: every new list re-reads through
`useRefreshOnChange` rather than polling.

### Backend

- **`services/missionAttention.ts`**, `GET /api/missions/:id/attention`: everything waiting on a human.
  Approvals and running tools carry the tool's name, description and timeout, the hosts/IPs/URLs in
  the arguments (`extractTargets`), the work order, and the agent's prose from the reply that asked
  (fences and tool JSON stripped, 600 chars) - only while that request is the one the task is paused
  on. Orders needing a note carry the error/stderr they stopped on. Failed orders exclude ones already
  retried (`retryOf`).
- **`factoryDirector.previewAdvance`**, `GET /:id/factory/preview`: what the next advance would start
  (agent, objective, target, new or existing order) or why it wouldn't, plus waiting counts. Seeding was
  split into a pure `planSeeds` so the preview and the real advance share it.
- **Assets** gained `POST` (manual, defaults to `unverified`), `PATCH {status}` and `DELETE`
  (`assetManager.deleteAsset` unlinks children and logs the new `asset_removed` event), with an
  ownership check on `:assetId`; the router is now behind `requireMission`.
- **Work orders** record `toolCallCount` (from the task, in `syncFromTask`).
- **`services/setupCheck.ts`**, `GET /api/setup`: Ollama reachable; each enabled agent's model and,
  when the built-in index serves the knowledge base, the embedding model (a bare name matches its
  `:latest`); each enabled recon tool that `listExecToolsWithStatus` says is unavailable, with an install
  command. A tool whose name resolves on PATH but fails the identity check (the python `httpx`) is
  reported as "a different X is on PATH".

### Frontend

- **Shared:** `ui/Notice` (critical = `role="alert"`, others `role="status"`) replaced every inline red
  error line; `ui/EmptyState` (icon, title, text, one action) replaced the grey one-liners in Assets,
  Work Orders, Findings, Reports and NoMission. `lib/appNav.ts` is a context any view uses to switch
  view, open the mission editor or prefill a scan (App provides it).
- **Dashboard:** `NeedsYouQueue` replaced `ApprovalQueue` (and `usePendingExecutions`): approval cards
  with tool description, targets, timeout, objective and agent text; guidance cards with a note box;
  failed cards with Retry; running cards with live output and Cancel; an sr-only live count. Live
  output is split into labelled tool lines (`lib/agentOutput.ts`). A "Next:" line from the preview, a
  Stop button, a no-scope link into the editor. `useAttentionAlerts` puts the count in the tab title
  and, if switched on with the bell, raises a browser notification when it grows while the tab is
  hidden (`8rack.notifyOnAttention`). `SetupChecklist` sits on top while anything is missing; Hide
  remembers the set of gaps (`8rack.setupChecklistHidden`), so a new gap shows it again.
- **Work Orders:** agent names, duration, tool-call count, Start on pending, Retry, a New work order
  sheet (`NewWorkOrderSheet`, also opened from an asset), and Inspect showing the transcript
  (`TaskTranscript`), final answer, and the tool runs and findings the order produced.
- **Assets:** add form; per asset a status select, Scan (opens Tools → Scans prefilled), New work
  order, Mark out of scope (appends to `mission.outOfScope` and sets it inactive), Remove with confirm.
- **Findings:** Add finding (`NewFindingSheet`, `tool: "manual"`), bulk status for the selected rows,
  sortable columns (`lib/findingSort.ts`, `aria-sort`).
- **Mission editor:** the status dropdown is gone. A pill shows the status and buttons offer only
  the moves the Director never makes: Pause / Send to review / Complete while active, Resume /
  Complete when paused, Complete / Reopen in review, Reopen when completed or cancelled. They save at
  once; Resume and Reopen go to `ready`. The form's reset now keys on the mission id, so a status save
  doesn't wipe typed edits. Under Scope and Out of scope each line is shown as read
  (`lib/scopeLines.ts`, mirroring `scopeMatcher.matchesEntry`): lines that match nothing are red;
  `host:port` and URLs with a path get a warning that ports/paths aren't enforced.
- **Nav:** the active item scrolls into view in the horizontal strip below `md`; nav is labelled.
- **Tool Registry:** search (name, id, description, executable), category filter, "Not installed
  only", and a live "N of M".

### Deferred

Port and path granularity in scope. The matcher still drops both; the editor now says so per line.

### Tests and verification

Backend 661 (was 649): `missionAttention.test.ts` (4), `setupCheck.test.ts` (3), preview tests in
`factoryDirector.test.ts` (3), asset delete (2). Frontend 253 (was 212): NeedsYouQueue, agentOutput,
SetupChecklist (4), ToolRegistry filters (3), scopeLines (15), MissionEditor status/scope (3),
FindingsTable sorting, FindingsView add/bulk, AssetsView controls (4), and the updated dashboard and
work-order tests. Typechecks and oxlint clean.

Seen live with a throwaway mission (deleted afterwards): the setup checklist against this machine
(flagged amass, katana, subfinder missing and the wrong httpx on PATH); the scope check on six kinds
of line; Pause saving at once, switching the actions to Resume/Complete and keeping unsaved scope
edits; the active nav item visible at 375px after switching to Tools; Registry search. Asset
POST/PATCH/DELETE (including a 400 on a bad status and 404 on a second delete), `/attention` and
`/factory/preview` (blocked reason for a paused mission) checked with curl. Not seen live: the queue's
cards against a real run, the transcript, adding a finding, bulk status.

## Phase 4: backend (2026-11-21)

PLAN.md Phase 4.

### Removed API surface

- `/api/plans`, `services/multiAgentOrchestrator.ts` (and its tests), `types/orchestration.ts`, the
  frontend's `types/multiAgentPlan.ts`, `PlanNotFoundError`/`InvalidPlanStateError`. The Factory
  Director replaced hand-authored plans; nothing called these.
- Orchestrator routes are read-only now: `GET /api/orchestrator/tasks?missionId=` and
  `GET /tasks/:id`. `POST /tasks`, `/continue`, `/resume`, `/guidance`, `/cancel` started or steered
  agent runs outside the work-order model on an unauthenticated server; work orders have their own
  start/guidance/cancel routes.
- Native Ollama tool-calling: `extensions/toolRegistry.ts`, `types/tool.ts`,
  `ollama.ts#resolveOllamaTools`/`streamChatWithTools`, `Agent.tools`, the `tools` field on
  `/api/chat` and `/api/agents/:id/chat`, `UnknownToolError`, `isValidToolNames`. No agent set
  `tools` and nothing was ever registered. An old agent file with a `tools` key still loads.

### One source for enums

Finding types/severities/statuses, asset types/statuses, report statuses and mission statuses are
`as const` arrays in `types/` with the type derived from each. `routes/findings.ts`, `routes/assets.ts`,
`routes/reports.ts`, `routes/missions.ts`, the Orchestrator's pseudo-tools and `nucleiParser.ts` used
their own copies; they import the lists now. `routes/validate.ts` has `isOneOf`, `oneOfMessage` and
`isStringArray`. The frontend mirrors the arrays (its own workspace can't import the backend at
runtime); `frontend/src/types/backendMirror.test.ts` imports both and fails on any difference. No
schema library: the bodies are small, and the hand-written 400 messages are part of the API.

### Route tests and status codes

`app.ts#createApp()` builds the whole app without listening; `index.ts` listens and hydrates.
`test-utils/httpHarness.ts` serves it on a random port and sends the Host and Origin the real
frontend sends (node:http, since fetch won't set Host), so hostCheck/originCheck/requireMission and the
mount paths are all exercised. `routes/missions.routes.test.ts` (6), `workOrders.routes.test.ts` (7),
`tools.routes.test.ts` (6) mock the service layer, so the real `backend/data` is never touched. They
cover validation, a cross-site write (403), a write to a missing mission (404), starting/cancelling
another mission's order through this mission's URL (404), `retryOf` from another mission, 409 while a
run is going, an out-of-scope request (403), and resume after a reject.

`POST /api/missions` and `POST /api/tools/request` now answer 201 (work orders, findings, assets and
agents already did). Report creation streams, so it stays 200.

### Persistence

- **Tasks** are written after every step, not only when an `advanceTask` run ends: `touch()` and the
  start of each `advance()` schedule a write, coalesced over 250 ms. A crash now loses at most the step
  in flight. A pending write is cancelled when its mission is deleted.
- **Execution output** moved to `execution-output/<executionId>.json`, written once when the run
  settles; `executions.json` keeps the record with empty stdout/stderr and `outputStored: true`.
  Loading merges it back (a missing file shows as a note in stderr). An old `executions.json` with
  output inline loads as before, and the next write moves the output out. `missionStore` gained
  `writeMissionRecord`/`readMissionRecord`, which check the subdirectory and record id as strictly as
  `missionDir` checks the mission id.

### Context budget

`services/contextBudget.ts#fitToContext`, called from `chatService.streamAgentChat` for every agent
call. The budget is `num_ctx` minus room for the reply (`num_predict` capped at a quarter of the
window, else an eighth). If the system prompt plus transcript is estimated over it, older tool results
are replaced, oldest first, by a short `{tool, success, elided: true, preview}` until it fits. The
objective, every assistant turn and human note, and the two newest results stay whole. Only what is
sent changes; the stored transcript keeps everything. Tokens are estimated at 3 characters each, then
calibrated from each reply's `prompt_eval_count` (smoothed, bounded to 1.5-4). Each shortening logs
`[chat] <agent>: shortened N older tool result(s)`. The "prompt filled the whole window" warning stays
as the backstop.

### Carried-over fixes

- **Time cap during a generation.** Each generation gets `AbortSignal.timeout` for the remaining
  budget; when it fires the task ends `max_time_reached` instead of running on.
- **IPv4-mapped IPv6.** `scopeMatcher.ipv4FromMapped` turns `::ffff:10.0.0.5` and `::ffff:a00:5` into
  `10.0.0.5` on both sides of a match, so an IPv4 out-of-scope entry catches them. Found on the way:
  the IPv6 extractor stopped at the first dot, turning `::ffff:10.0.0.6` into `::ffff:10` (a valid,
  different address) and blocking an in-scope request.
- **Rejected tools requested again.** An exact repeat (same tool and arguments) of a request the human
  rejected in this task is answered with a refusal instead of a new approval card; a second refused
  repeat pauses the task for a note.
- **Report prose.** The Report Writer's prompt now gives each finding's status and asks for
  conditional impact wording ("if confirmed...") for anything not confirmed. Nothing checks the
  output yet.

### Not done

- MCP steps 3 and 4.

### Live mission rerun at 16k (2026-11-21)

This was a throwaway mission with scope `127.0.0.1`, using the default agents (qwen2.5-coder:7b) and
`OLLAMA_NUM_CTX` 16384. The human approved every tool run in the UI. The run went from start to `idle`
with no failed orders and nothing waiting for a human note. It created 7 work orders and 6 tool runs
(5 nmap, 1 http_request), and confirmed 5 findings.

**What worked:**
- Recon made 9 calls. They were coherent, and it ended with a closing message.
- Each validator made 3 calls and recorded a verdict through `validate_finding`.
- Per-step persistence held throughout.
- Every finished run's output was in `execution-output/<id>.json`.

**What the context budget did:** nothing, and that was correct. The largest transcript was recon's,
at about 7,350 characters (about 2.5k tokens). No `[chat] ... shortened` line was logged. At 16k
tokens, a mission this small never gets close to the limit. The elision path is covered by tests
only.

**What the operator would notice:**
- **Validators run the full scan again.** Four of the five validators asked for the same
  `nmap -sV --top-ports 1000` that recon had already run, just to confirm one port. Each one is a
  separate approval card for no new information. A validator should read the existing execution
  first, or be offered a narrower check, such as one port with `-p`.
- **The web-analyzer made no tool calls.** It wrote two "findings" as markdown JSON blocks without a
  `tool` key, so nothing was recorded. One of them was an invented reflected XSS on `/search?q`. It
  also swapped which port runs what, and ended by asking the user a question. The order was labelled
  `noOutcome`, which was correct. This is the first time the Phase 1 "no tool used" label has been
  seen on a real order. Nothing it made up reached the findings. The problem is prompt-following in
  the 7B model, not the context budget.
- **Duplicate assets.** The same port showed up as `port 3001/tcp`, `service 3001/tcp:http`,
  `service 3001` and `service http`. Agents' `upsert_asset` values aren't normalized against what the
  parsers recorded.

### Tests

Backend 667 (661 before; the plans and native tool-calling tests went with their code). New tests:
- route tests (19)
- `contextBudget.test.ts` (5) and a chatService check that the shortened messages are what reach Ollama
- per-step task persistence
- execution output on disk (3)
- the time cap during a generation
- repeated rejections (2)
- mapped IPv6 and the extractor (12)
- report status in the prompt

Frontend 260 (253 before; the mirror test added 7). Typechecks clean; oxlint shows only warnings that
were already there.

## MCP tool server (step 3, 2026-11-08)

Step 3 of "Planned: MCP servers as the tool and RAG providers" above - **the first time agents call a
server's tool by name**. A new Python MCP server (`mcp-servers/tools/`) runs recon tools on a scanning
host, and 8Rack calls them through the exact same request → human approval → scope-checked execution
path every local tool already uses. The enable switch and the Orchestrator-catalog registration, held
back from steps 1-2 because nothing called a tool yet, land here.

### The tool server (`mcp-servers/tools/`)

Built to the RAG server's conventions (own venv, `.env.example`, README, pytest, stateless
streamable-HTTP MCPServer, the same constant-time bearer-token middleware). What differs follows from
it running on a separate scanning host rather than loopback-only:

- **A fixed catalog, not "run any command".** `catalog.py` lists eight recon tools (nmap, httpx,
  nuclei, subfinder, dig, whois, ffuf, katana). Each becomes one MCP tool whose single `args`
  parameter is the argv appended after a fixed `executable` + `default_args` prefix - the same
  `defaultArguments` vs caller-supplied split 8Rack's own ExecTools use. The catalog's binaries don't
  need to be installed for the server to start; a missing one surfaces as a failed run with a clear
  message when that tool is actually called.
- **`runner.py` runs it safely:** argv only (never a shell string), a per-tool timeout, output capped
  per stream, path-shaped arguments confined to the workspace (the server owns path containment for
  *its own* filesystem, since 8Rack's workspace check is about a different machine), and the whole
  process group killed on timeout or when 8Rack disconnects.
- **HTTPS for a real host.** `config.py` binds loopback by default; a non-loopback bind must serve
  HTTPS, either directly (TLS cert/key) or behind a TLS-terminating proxy (`TOOLS_MCP_BEHIND_TLS_PROXY`,
  with `TOOLS_MCP_ALLOWED_HOST` for the proxy's public name so the SDK's DNS-rebinding guard accepts
  it). This matches 8Rack refusing plain http to anything but localhost.
- Tests: 30 pytest cases (config incl. the HTTPS rule, the runner incl. timeout/path-escape/missing
  binary, and the server's tools + bearer middleware), run with `.venv/bin/python -m pytest -q`.

### What 8Rack keeps (the whole approval model is unchanged)

An MCP execution is an ordinary `ExecutionRecord` with an `mcp: {serverId, toolName}` marker, so it
rides the existing machinery rather than a parallel one:

- **`requestExecution`/`confirmExecution`** (`toolManager.ts`) branch on that marker. The request is
  parked at `pending_confirmation` exactly like a local tool - MCP tools always require confirmation,
  because the approval gate is 8Rack's and the server can't tell an approved call from an unapproved
  one. On confirm, `runMcpRecord` calls the server (`mcpClient.ts#callMcpTool`) instead of spawning a
  process, then settles the record identically: raw stdout/stderr/exit code, findings ingestion,
  history, the concurrency cap, and an `AbortController` so a cancel/disconnect reaches the in-flight
  call. No local path/executable check (the server owns its filesystem); no live stdout streaming over
  MCP yet (only the final result lands).
- **Scope is enforced, never bypassed.** `checkExecutionScope` runs at request *and* confirm time,
  keyed on the arguments, so it works whoever executes them. MCP tool ids are deliberately never in
  `LOCAL_ONLY_TOOL_IDS`: a tool on a scanning host reaches targets over the network by definition, so
  it always goes through the full check - an out-of-scope target blocks outright, and "no identifiable
  target under a strict scope allowlist" blocks too.
- **Findings parsers keep working.** `ingestExecution` parses an MCP execution under its underlying
  tool name (`record.mcp.toolName`, e.g. `nmap`), not the `<server>.nmap` catalog id, so an MCP nmap
  feeds the nmap parser automatically.

### The enable switch and the catalog

- **Discovered tools start disabled.** `mcpClient.ts` now keeps a registry of callable tools (rebuilt
  from online servers on every refresh) and a persisted enabled-flag map
  (`backend/data/mcp/tool-overrides.json`, gitignored). A human enables a tool via
  `PATCH /api/mcp/tools/:id` from Tools → MCP servers (the panel gained a per-tool power toggle, an
  `enabled` pill, and copy saying approval + scope still apply). The qualified id is `<serverId>.<tool>`
  so two servers offering `nmap` never collide.
- **Enabled tools join the Orchestrator catalog.** `buildToolsPreamble` lists each enabled MCP tool by
  its qualified id, filtered by the agent's `execTools` allowlist exactly as local tools are. The
  request-time allowlist enforcement in `advance()` already gated any non-pseudo tool id, so it covers
  MCP tools with no change; a disabled or unknown id fails the request and pauses the task for guidance.
- New settings: `MCP_TOOL_TIMEOUT_MS` (default 15 min) bounds one tool call, far longer than
  `MCP_REQUEST_TIMEOUT_MS` (discovery). The server's token is still only ever in `MCP_TOKEN_<ID>`.

### Verified

All three suites green: backend (`tsc --noEmit`, 624 Vitest, build), frontend (`tsc -b`, oxlint, 195
Vitest, build), python (30 pytest). Plus a live cross-language round-trip the mocked unit tests can't
cover: the real tool server started on loopback, and the backend's own `mcpClient` discovered all eight
tools (disabled), enabled one (persisted), and called `dig` on the server - the real binary ran and its
raw stderr/exit code came back through the full MCP path. Not verified: a real remote host over HTTPS
(no scanning host exists yet), and live output streaming (coarser over MCP by design).

### Next (unchanged from the plan)

`extensions/toolRegistry.ts` and `types/tool.ts` (plus the native tool-calling branch in
`chatService.ts` that reads them) can now be deleted - see TODO.md. Then step 4: run a mission both
ways and remove the local executor once findings/assets/reports match.

### Brought onto the reviewed `main` (2026-11-22)

This step was built on the `main` from before the 2026-11 review phases and merged onto the reviewed
`main` afterwards. What changed in that merge:

- The confirm route now answers when the run starts (`onStarted`), not when it ends. The MCP path
  didn't call `onStarted`, so an approved MCP call would have left the approve request open forever.
  `runMcpRecord` now fires it once the call is under way.
- The RAG server (step 2) had already landed with its own `mcpClient.ts#callTool`. The knowledge-base
  server's tools are kept out of the callable registry and get no enable switch, since
  `knowledgeBase.ts` calls them with their own arguments, not as argv tools. `callMcpTool` reuses the
  shared `openClient`.
- Execution output now lives in `execution-output/<id>.json`; MCP runs go through the same
  `persistExecutions`, so nothing changed for them.
- The "MCP step 3" item in `TODO.md` was closed; "Scope for MCP tools" was closed with it (MCP tools
  are scope-checked with no exemptions). Two parts of step 3 weren't built and stay open in `TODO.md`:
  the setting that picks local or MCP execution for a tool, and live output for MCP runs.

## Validators reuse runs instead of re-scanning (2026-11-21)

Follow-up to the 16k run above, in which 4 of 5 validators asked for the same
`nmap -sV --top-ports 1000` that recon had already run. Each one was an approval card for output
that already existed.

- `orchestrator.ts#findReusableRun`: an identical request (same tool and arguments) to a successful
  run of a read-only scanner in this mission from the last 24 hours is answered with that run's
  recorded output, marked `reused`. Nothing runs, so there's no card. The run is kept in
  `task.reusedExecutionIds`, and a verdict counts it in `validationExecutionIds`.
- The validation objective no longer says "reproduce it with a real tool". It asks for one narrow
  check (`nmap -sV -p <port> <host>`, or `http_request`), and says a repeated scan returns recorded
  output.
- Inspect labels a reused result "earlier run reused, not run again", and counts reused runs in the
  Produced list.

Tests: 6 in `orchestrator.test.ts` covering:
- reuse instead of an approval;
- the second repeat getting a short reminder;
- a narrower command still asking for approval;
- no reuse of failed, stale, other-mission or bash runs;
- the newest run picked when several match;
- the verdict resting on the reused run.

Plus 2 in `TaskTranscript.test.tsx`. Backend 673, frontend 262.

**Live, on a throwaway mission scoped to `127.0.0.1`** (`qwen2.5-coder:7b`, a human approving in the
UI): recon ran the broad scan once. **No validator asked for it again.** Of five validator orders:
- Two asked for a one-port check (`-p 3001`, `-p 3000`), each approved by the human.
- Three asked for one of those same checks again, got the recorded output, and needed no card.

Four findings were confirmed, each resting on one recorded run. One validator ran its check but
ended in prose without a verdict. The Director seeded a second order for that finding, which got the
reused run and recorded the verdict (see TODO.md).

## A cancelled order no longer leaves its run "waiting" (2026-11-23)

Found while stopping the first MCP tool test: the recon agent asked for `tools.nmap` on the Kali tool
server, and the test was stopped by cancelling that work order. The request was rejected and the
dashboard showed nothing waiting, but `GET /factory/run` still said `waiting_approval` for the
cancelled order. A run parked on an approval only changed state when a tool run settled or a new run
started, and cancelling an order does neither. Stop didn't help either: a parked run has no
generation to abort.

- `missionRunner.ts#workOrderCancelled`, called by the cancel route: a stopped run parked on that
  order re-settles on any other order still waiting, or goes `idle`. A running run is left alone.
- `settledState`'s lookup of the parked order is now `parkedState`, shared by both.

Tests: 4 in `missionRunner.test.ts` (goes idle, moves to another waiting order, ignores another
order or a running run, no run at all) and 1 in `workOrders.routes.test.ts`. Backend 697.

Live: the same mission parked on `tools.nmap` again, the order was cancelled from Work Orders, and
the run state went straight to `idle`. No scan ran.

## First live mission on the MCP tool server (2026-11-23)

The tool server ran in the `kali-ai` container (host network, loopback, bearer token), with all eight
`tools.*` tools enabled. The throwaway mission "MCP tools test (local)" was scoped to `127.0.0.2`,
where a Python `http.server` on port 8080 served an index, a login form, `/api/status.json`,
`/admin/`, a `robots.txt` and a fake `.env`. The rules said to use the `tools.*` tools. A human
approved every card in the UI (`qwen2.5-coder:7b`).

**It works like a local run.** 16 approved MCP runs ran on Kali and settled (13 completed, 3 failed
on a wordlist path); 2 more were rejected:
- nmap found `8080/tcp open http SimpleHTTPServer 0.6`. The nmap parser recorded the port and
  service findings and the port/service assets, as for a local run.
- httpx recorded the live host, katana found all four pages, and ffuf found `.env`, `admin`, `api`,
  `index.html`, `login.html` and `robots.txt`.
- Output landed in `execution-output/`. A refused argument came back with the server's message
  (`"/workspace/wordlists/common.txt" resolves outside the workspace root`).

The run ended with 17 findings (13 confirmed, `.env` among them as medium), 13 assets, and 16
validator orders completed.

**What it showed** (all in `TODO.md`):
- The server's workspace was empty, so the first MCP ffuf failed on `wordlists/common.txt`. Copying
  `backend/workspace/wordlists` into the container fixed it. Told about the missing file, the recon
  agent guessed `/workspace/wordlists/...`, which the server refuses.
- Validators ignored the "use `tools.*`" rule. They ran local `http_request` 14 times and local nmap
  once.
- MCP runs are never reused. The Web Analyzer's repeats of recon's httpx, nmap and katana, and the
  retried recon order's four scans, each needed a new card.
- Both recon orders stopped at `MAX_ORCHESTRATOR_TOOL_CALLS` (20). In each, 10 calls were
  `upsert_asset`, so only 4-6 were scans.
- The Web Analyzer left four `potential_vulnerability` findings rated high or medium ("Potential
  login page exposure", ...) that no run backs.

Also seen live for the first time: a guidance note sent from the Needs-you queue, and a failed recon
order retried.

## Record-only calls get their own cap (2026-11-23)

From the MCP mission above: both recon orders stopped at `MAX_ORCHESTRATOR_TOOL_CALLS` (20) with 10
calls spent on `upsert_asset`, so only 4-6 were scans.

- `orchestrator.ts#spendToolCall` takes the tool. `create_finding`, `upsert_asset` and
  `validate_finding` (`RECORDING_TOOLS`) count against `MAX_ORCHESTRATOR_RECORD_CALLS` (default 60) in
  `task.recordCallCount`. Everything else, including lookups and malformed calls, still shares the
  20-call cap, so the loop guard holds, and the time cap bounds both.
- `toolCallCount` stays the total, so the "N tool calls" in Work Orders is unchanged. A task saved
  before this has no `recordCallCount`, so all of its calls count against the 20.

Tests: in `orchestrator.test.ts` the create_finding cap test now expects the record cap. Two are new:
more findings than the tool-call cap allows complete normally, and lookups mixed with record calls
still stop at 20. Backend 699, frontend 265. Not run live yet.

## MCP scanner runs are reused too (2026-11-24)

From the first MCP mission: the Web Analyzer's repeats of recon's httpx, nmap and katana, and the
retried recon order's scans, each put a new card in front of the human for an identical command.
`findReusableRun` returned early for any id outside the local scanner list, so `tools.nmap` never
matched.

- A record now qualifies when its scanner name is reusable: `mcp.toolName` for an MCP run, the
  tool id for a local one. It still has to match the requested catalog id exactly, so a local nmap
  and `tools.nmap`, or two servers' nmap, never stand in for each other.

Tests: 3 in `orchestrator.test.ts`. They cover an identical `tools.nmap` request reusing the earlier
MCP run, local/MCP/other-server runs not crossing over, and a non-scanner MCP tool not being reused.
Backend 702. Not run live yet.

## Agents are told where MCP tool paths resolve (2026-11-25)

From the first MCP mission: told a wordlist was missing, an agent guessed
`/workspace/wordlists/...`. The tool server refused it, because it was outside the server's workspace
(`/workspace/8rack`).

- `buildToolsPreamble` adds one note under the MCP tool lines whenever at least one is offered. File
  paths go to the scanning host relative to its workspace (e.g. `wordlists/common.txt`), absolute
  paths are refused, and a file in 8Rack's workspace may not exist there. 8Rack doesn't know the
  server's absolute path and doesn't need it, since relative paths resolve in it.
- Syncing `wordlists/` automatically was left out. The server only runs a fixed catalog and has no
  file-write tool, and a one-time `docker cp` (in DEVELOPMENT.md's environment notes) covers it.

Tests: 2 in `orchestrator.test.ts`. They cover the note appearing once with MCP tools offered, and not
at all when none is. Backend 704. Not run live yet.

## A validator can't confirm without a run (2026-12-03)

The first of the tool-output grounding fixes, which aim to keep small local models from presenting
claims as real. Earlier runs confirmed a misidentified `ppp?` service and an "Outdated Python" as high
with nothing run. Since 2026-11-21 such a verdict was only labelled "Unverified".

- `runValidateFinding` refuses `confirmed` when the task has no completed run, counting both its own
  runs and any earlier run reused for it. It returns a failed tool result telling the agent to request
  a check first, or to record `false_positive`/`duplicate` if it can't reproduce the finding. The
  finding is left unchanged.
- Refuting verdicts are still accepted without a run, since they only keep a claim out of the report.
  A validator that gives up and ends in prose leaves the finding `potential`, and the Director seeds
  another order for it, as before.
- The validator's system prompt (`backend/data/agents/vulnerability-validator.json`) now tells it to
  check with a tool and judge from that output. Before, it said to reproduce "from the evidence given".

Tests in `orchestrator.test.ts`: 3 new. They cover `confirmed` refused with no run and the finding
unchanged, a rejected run not counting, and `false_positive` accepted without a run. Three existing
tests that confirmed with no run now either use a recorded run or refute. Backend 707. Not run live
yet.

## Findings and verdicts written as text are sent back (2026-12-03)

The second tool-output grounding fix. In the 2026-11-23 MCP mission the Web Analyzer wrote its
findings as markdown JSON with no tool call, one of them an invented XSS, so nothing was recorded. On
2026-11-21 a validator ran its check, reasoned to a verdict and stopped in prose. Both ended the task
with nothing recorded.

- `recordingCorrection` runs on a reply that would end the task. It finds a finding-shaped object
  (`severity` plus `title`/`type`, also one level inside a wrapper) or, for the validator, a task that
  never called `validate_finding`, and sends one note back instead of ending:
  - for a finding, nothing was recorded, the `create_finding` form, and to drop anything no tool
    output in the task supports;
  - for the validator, to record a verdict, that `confirmed` needs a run, and to use `false_positive`
    otherwise.
- At most `MAX_RECORDING_CORRECTIONS` (2) per task. Corrections don't count as tool calls, so an order
  that still records nothing keeps "no tool used".
- A validator whose `validate_finding` was refused isn't asked again. It already got a reason (for
  example the new run requirement for `confirmed`).
- Not covered: a finding recorded with `create_finding` that no run supports. That stays in `TODO.md`.

Tests: 6 in `orchestrator.test.ts`. They cover a corrected finding getting recorded, a nested wrapper,
the cap, plain prose left alone, a validator asked for its verdict, and a refused validator not asked
again. Backend 713. Not run live yet.

## Findings no run backs stay out of the one-click report (2026-12-03)

The third tool-output grounding fix. The Web Analyzer's "Potential …" findings in the MCP mission
were recorded with `create_finding`, and nothing 8Rack ran backed them. Once confirmed, any such
finding went into the dashboard's "Generate report now" like a scanned one.

- `reportEvidence.ts#isBackedByRun` is true when the finding has `executionIds`, non-empty
  `validationExecutionIds`, or evidence that `collectEvidence` finds in recorded output.
  `routes/findings.ts#withBacking` adds it as `backedByRun` to every finding a route returns: list,
  search, create, patch and CVE lookup. It is never stored.
- UI:
  - the Findings table labels unbacked findings "No run", and the detail drawer says why;
  - selecting one for a report shows a warning;
  - the dashboard's one-click report takes only backed confirmed findings, and its text says how many
    it left out and where to pick them. The button is hidden when none are backed.
- Select-all still selects everything, since bulk status changes (marking invented findings
  `false_positive`) need it. A finding a human picks still goes in, and the report's evidence section
  already marks it as having no recorded output.
- Checked on the 2026-11-23 MCP mission: of 17 findings, exactly the 4 Web Analyzer "Potential …"
  ones come back `backedByRun: false`, show "No run", and trigger the selection warning. No console
  errors.

Tests:
- `reportEvidence.test.ts`: 4.
- New `routes/findings.routes.test.ts`: 2. They cover the flag on list and patch, and that it isn't
  stored.
- Frontend: dashboard 2, table 1, details 2, view 1.

Backend 719, frontend 271.

## Report prose is checked against the findings (2026-12-03)

The fourth tool-output grounding fix. The report prompt already asked for conditional wording and no
invented details, but nothing checked the reply. A live report had described made-up evidence as real
right next to the label saying nothing backed it.

- New `services/reportProseCheck.ts`. `checkProse(summary, narratives, findings, evidence)` returns
  `ProseIssue[]`. It is deterministic, with no second model call. It splits the text into sentences
  and checks four things:
  - `unknown_reference`: a CVE id, IPv4 address, or URL on a target host that appears nowhere in the
    findings' fields, metadata, evidence or recorded output. Links to other hosts (OWASP, vendor
    advisories) are references and aren't checked.
  - `overstated_status`: confirmed/verified/exploited wording on a finding whose status isn't
    `confirmed`.
  - `claimed_evidence`: "the scan showed…", "we observed…" on a finding with no recorded output.
  - `severity_mismatch`: "critical vulnerability" and the like, above the finding's own severity.

  Sentences with hedging words (if, would, may, not, needs, potential…) are skipped for the last
  three, so the conditional wording the prompt asks for doesn't trip it. The summary covers every
  finding, so only references are checked there.
- `reportManager.ts` runs it on the split narratives. Flagged sentences stay where the model wrote
  them. They are listed in a "## Prose Check" section after the Evidence Check, with where each one
  is and why, and stored as `Report.proseIssues`: empty when clean, undefined on older reports.
  Removing them was rejected: a human reviews every report anyway, and silently cutting sentences
  could leave a narrative that reads wrong.
- Frontend: `ReportsPanel` labels a flagged report "N unsupported statements". Opening it shows a
  warning that points at the Prose Check section. `PROSE_ISSUE_KINDS` is mirrored and covered by
  `backendMirror.test.ts`.
- Limit: it's pattern-based, so a paraphrased overstatement gets through. Kept in TODO.md.

Tests:
- New `reportProseCheck.test.ts`: 11.
- `reportManager.test.ts`: 2.
- New `ReportsPanel.test.tsx`: 2.
- Mirror: 1.

Backend 732, frontend 274.

## A tool-call compliance harness (2026-12-03)

The fifth tool-output grounding item, from POLISH D5. Until now, how well a small model followed the
plain-text tool-call convention was known only from anecdotes in live runs.

- New `services/toolCallCompliance.ts` and the CLI `src/cli/toolCallCompliance.ts`
  (`npm run compliance`).
  - Five scenarios cover the factory's three agents, using the director's real opening objectives.
    Those are now exported from `factoryDirector.ts` (`reconObjective`, `webAnalyzerObjective`,
    `validatorObjective`), so the harness can't drift from what orders actually get.
  - Later-turn scenarios add canned tool results.
  - Each sample gets the real tools preamble: `buildToolsPreamble` is now exported, with an optional
    `PreambleContext` that supplies the mission and findings/technologies state without a mission on
    disk.
  - Replies are classified, never acted on.
- Classifier outcomes:
  - `expected_call` and `other_call`;
  - `unoffered_tool`;
  - `copied_example`: arguments carrying the preamble's worked-example text;
  - `written_record`, `claimed_result`, `malformed_call` and `plain_text`.

  A call alone in a code fence counts as "call only", because the parser's strict path accepts it and
  every model tried writes one.
- When a real task would send the reply back, the harness replays the orchestrator's own note and
  classifies one more reply. The note logic was split out as `orchestrator.ts#recordingCorrectionNote`,
  and `writtenRecordIn` and `claimsToolResult` are exported for the classifier.
- First measurements, qwen2.5-coder:7b, 5 samples per scenario over three runs:
  - The opening calls are reliable: 80-100% on task and 100% well-formed. The off-task calls were
    `query_findings` before scanning, and once `list_directory` on the workspace.
  - Recording the `.env` finding from output: 100%.
  - The verdict after a reproduction was 0-20% on the first reply, which was prose. After the note, 5
    of 5 replies in one run copied the `validate_finding` example's XSS notes. In another run 2 copied
    them and 2 called it a "duplicate" with no basis. That gap is now in TODO.md.
- qwen3.8:27b, 2 samples: all calls well-formed. At the verdict step it called `query_findings` to
  check for duplicates rather than giving a verdict.

Tests: new `toolCallCompliance.test.ts`, 18.

Backend 750, frontend 274.

## Recording examples are placeholders, and copying one is refused (2026-12-03)

This is the first gap the compliance harness found, fixed and then measured again with it. The
preamble's examples for the recording tools were concrete:
- `create_finding`: "Reflected XSS in search" on `/search?q`;
- `upsert_asset`: `api.example.com`;
- `validate_finding`: notes reading "Reproduced against /search?q=<script>...".

After reproducing an exposed `.env`, a qwen2.5-coder:7b validator first answered in prose. Once the
recording note sent it back, it called `validate_finding` with those XSS notes word for word in 5 of 5
samples, and in another run in 2 of 4. A real task has a completed run at that point, so the
"confirmed" verdict would have been accepted.

- `orchestrator.ts#EXAMPLE_PLACEHOLDERS`: the three examples now show only the format, with `<...>`
  placeholders ("<the command you ran and what its output showed>"). Each example is followed by a line
  saying to fill them from this task's tool output.
- `copiedExamplePlaceholder`: a `create_finding`, `upsert_asset` or `validate_finding` call whose
  arguments contain any placeholder is refused, and nothing is recorded. This check runs before parsing.
- The harness's `copied_example` outcome now counts the same strings (`EXAMPLE_MARKERS` is
  `Object.values(EXAMPLE_PLACEHOLDERS)`), so the two can't drift apart.
- Re-measured: two runs, 5 samples each, qwen2.5-coder:7b.
  - The verdict after the note was on task in 10 of 10 samples, and none copied a placeholder.
  - The notes now describe the `.env` response, e.g. "accessible and contains sensitive information,
    confirmed by the HTTP request".
  - The other scenarios didn't get worse: `web-record` was 100% both times.
- Still open: 4 of those 10 verdicts were "duplicate of an existing confirmed finding" when none
  exists. Moved to TODO.md.

Tests:
- `orchestrator.test.ts`: 4. They check that the preamble has placeholders and no XSS example, and that
  `validate_finding` (even with a run), `create_finding` and `upsert_asset` are each refused.
- `toolCallCompliance.test.ts`: the copied-example case now uses a placeholder.

Backend 754, frontend 274.

## A duplicate verdict has to name what it repeats (2026-12-03)

The compliance harness found a second gap after the placeholder fix. A qwen2.5-coder:7b validator gave
4 of 10 verdicts on a lone `.env` finding as "duplicate of an existing confirmed finding", and the
mission had no other finding. A duplicate verdict takes a finding out of the report, so an invented
one hides a real issue.

- `validate_finding` with `"duplicate"` now needs `duplicateOf`. Refused, with nothing recorded:
  - a missing `duplicateOf` (at parse time);
  - an id that isn't another finding in the same mission: unknown, the finding itself, or from
    another mission (in `runValidateFinding`).

  The preamble line and the validator's checklist item (5) say so.
- The link is stored as `Finding.duplicateOf` (`findingsManager.ts#validateFinding`). A later
  non-duplicate verdict clears it, and so does a human status change, since that doesn't say what the
  finding duplicates. `FindingDetails` shows "Duplicate of <title>" as a link, or says that finding is
  gone.
- The harness has a new scenario, `validator-duplicate`: the same exposure reported twice, with both
  listed by `query_findings`. It expects `"duplicate"` with `duplicateOf` set to the first finding.
  `expected` now gets the call's arguments too (`ExpectedCall`).
- Re-measured, qwen2.5-coder:7b:
  - `validator-verdict`: 10 of 10 verdicts on task after the note, all `confirmed`. No invented
    duplicates.
  - `validator-duplicate`: 0 of 5. It confirmed the repeat instead. That's the milder failure, since
    both findings rest on a real run. It is in TODO.md with an idea for a deterministic check. There is
    no measurement from before this change, so it's unknown whether the model ever caught a real
    duplicate.

Tests:
- `orchestrator.test.ts`: 4. They cover a missing id, a bad id (unknown, itself, another mission), the
  link being recorded, and the preamble.
- `findingsManager.test.ts`: 1, covering when the link is cleared.
- `toolCallCompliance.test.ts`: 1.
- `FindingDetails.test.tsx`: 2.

Backend 760, frontend 276.

## Findings at the same place, and duplicates the validator can actually mark (2026-12-04)

The duplicate-of-nothing fix left the other half open. Given the same `.env` reported twice, with both
in a `query_findings` list, a qwen2.5-coder:7b validator confirmed the repeat 5 of 5 times. The live
MCP mission shows why ingest never joins such pairs: the same resource arrives under different types.
- `interesting_file ".env"` from ffuf vs `potential_vulnerability "/.env"` from the Web Analyzer.
- `directory "login.html"`, `endpoint "http://…/login.html"` and "Potential login page exposure".
- Two httpx `endpoint` records for the root, one with ` [200] [MCP test target]` stuck to its value.

What changed:
- New `services/findingLocation.ts`. `findingLocation` normalizes target and value into one place, for
  types that name a path. `sameLocationFindings` lists the others at that place, leaving out findings
  settled as false positive or duplicate. Against the live mission it groups exactly the pairs above.
  It also groups recon facts at a path (`admin (301)` with its httpx endpoint), which is harmless:
  only validator orders act on the list.
- The same place isn't the same issue, so nothing is merged automatically:
  - `factoryDirector.ts#validatorObjective` names the confirmed or reported findings at the same
    place, and says to record `"duplicate"` with that id if it's the same issue, or judge it on its
    own if not.
  - `routes/findings.ts#withViewFields` (was `withBacking`) adds `sameLocationAs` to every finding.
  - `FindingDetails` lists them: "Same place on the target as … Compare them before reporting both".
- `orchestrator.ts`:
  - `resolveDuplicateOf`: with `duplicateOf` missing, the one other mission finding id named in the
    notes is used. Two named ids are refused rather than guessed between.
  - `duplicateSeverityRefusal`: a duplicate of a finding rated lower than this one, by the verdict's
    own severity if given, is refused.
  - The refusal for a missing id now says where the id goes. The old wording ("if no other finding is
    the same issue, it isn't a duplicate") made the 7b switch to an invented `false_positive` ("the
    evidence does not confirm…") in 10 of 10 replies.
- Harness:
  - A refused `validate_finding` call is answered with the orchestrator's refusal before the next
    reply (`sendBackFor`, with `missionFindings` per scenario).
  - New scenario `validator-same-place`: a high "uploaded HTML runs script in /uploads/" at the place
    of a confirmed info directory listing.

Measured, qwen2.5-coder:7b, 5 samples per run:

| Scenario | Result |
|---|---|
| `validator-duplicate`, hint only | 5/5 called it a duplicate, with the id in the notes rather than `duplicateOf`. |
| The same, after that refusal (old wording) | 10/10 `false_positive`, with invented reasoning. |
| The same, with ids taken from notes | 20/20 marked correctly, over four runs. |
| `validator-same-place`, before the severity check | 3/10 called it a duplicate of the listing. |
| `validator-same-place`, with the severity check | 2/10 still asked for "duplicate" after one note. That request is refused too, so no wrong duplicate is recorded. |
| `validator-verdict` (lone finding) | Still 10/10 `confirmed`, no invented duplicates. |

Left in TODO.md: the one-click report still takes both findings of an unsettled pair.

Tests:
- New `findingLocation.test.ts`: 4.
- `orchestrator.test.ts`: 3, covering an id from the notes, two ids in the notes, and the lower-rated
  original.
- `factoryDirector.test.ts`: 3.
- `findings.routes.test.ts`: 1.
- `toolCallCompliance.test.ts`: 2.
- `FindingDetails.test.tsx`: 2.

Backend 773, frontend 278.

## Likely repeats left out of the one-click report (2026-12-04)

The open item from the section above is now fixed. The dashboard's "Generate report now" took every
backed confirmed finding. So when two findings were at the same place and the validator hadn't settled
them as duplicates, both went into the report.

How it works now:
- `frontend/src/lib/reportSelection.ts#selectForReport` goes through the confirmed findings oldest
  first.
- It leaves out a finding when a finding it has already taken is listed in that finding's
  `sameLocationAs` and has the same severity.
- A finding at the same place with a different severity stays: an info listing and a high XSS on one
  path are likely two issues. The backend applies the same rule when it refuses a duplicate verdict
  against a lower-rated original.
- A finding that was left out for having no run behind it doesn't count as taken. So a backed
  finding at its place still goes in.
- The dashboard says how many it left out as likely repeats. A human can still select them on the
  Findings page.

Tests: `reportSelection.test.ts` 4, `FactoryDashboard.test.tsx` 1. Frontend 283.

## Fourteen more tools on the MCP tool server (2026-12-04)

The user asked for more tool support, in four groups (web vulnerability scanners, recon breadth,
content discovery, TLS checks), on the MCP tool server only. None of the binaries is installed on the
8Rack machine. The scanning host (Kali) is where they belong.

Added to `mcp-servers/tools/tools_server/catalog.py`, each with a parser in `backend/src/parsers/`:

| Group | Tools |
|---|---|
| Web vulnerability scanners | nikto, sqlmap, dalfox, wpscan |
| Recon | naabu, dnsx, gau, waybackurls, whatweb, wafw00f |
| Content discovery | feroxbuster, gobuster, arjun |
| TLS | sslscan |

Left out:
- masscan, because it needs raw sockets and root, and naabu covers fast port scans;
- dirsearch, because it repeats feroxbuster and gobuster;
- testssl.sh, because sslscan's output is simpler to parse line by line.

Decisions:
- **Default arguments pin the output format** the parser reads:
  - nikto: `-ask no -nointeractive`;
  - sqlmap: `--batch --disable-coloring`;
  - wpscan: `--no-banner --format json`;
  - naabu and dnsx: `-silent`;
  - whatweb: `--color=never`;
  - feroxbuster: `--no-state --quiet`;
  - sslscan: `--no-colour`.
- **`blocked_args`**: a new `CommandSpec` field. The runner refuses a listed argument (exact, or
  `flag=...`) before anything runs. It covers:
  - sqlmap's `--eval`, which runs Python on the scanning host;
  - its OS, file, registry and SQL-shell options;
  - its data dumps (`--dump`, `--dump-all`, `--passwords`, `--search`), since a bug bounty report needs
    the injection point, not the data;
  - naabu's `-nmap-cli` (a command string);
  - whatweb's `--custom-plugin` (inline Ruby);
  - wpscan's password attacks;
  - dalfox's `server` and `mcp` modes.
- **Ratings follow how much the output shows.**
  - dalfox: `[V]` is high, `[R]` medium, `[G]` low.
  - sqlmap: only the "identified the following injection point(s)" block counts, at high. "Might be
    injectable" lines are ignored.
  - wpscan: database matches are medium at confidence 0.6, because they're matched on version, not
    tested.
  - nikto: medium for source control, env, backup and config hits; low for directory indexing; info for
    the rest (mostly missing headers).
  - sslscan: SSLv2 is high; SSLv3 and an expired certificate are medium; TLS 1.0 and 1.1, ciphers under
    128 bits, RC4, DES and MD5 are low; heartbleed is high.
- **Archived URLs aren't live.** gau and waybackurls results are info endpoints at confidence 0.4,
  tagged `archived` and titled "Archived URL". URLs differing only in parameter values are folded, static
  files are skipped, and a run records at most 300.
- **Values put the place first,** so `findingLocation.ts` lines them up with ffuf and agent findings:
  - sqlmap and arjun use `<url>?<param>`;
  - dalfox uses `<url>?<param> (<kind>)`, so a reflection and a verified hit on one parameter don't
    merge;
  - nikto uses `<path> <message>`, so two missing headers on `/` stay apart;
  - feroxbuster uses the full URL;
  - gobuster uses the path.
- **Same shapes as the existing parsers where they overlap.** naabu's port finding matches nmap's
  (type, target, `80/tcp`). Technology titles are product and version ("Apache 2.4.41"), because the
  title is what the CVE lookup searches for.
- **Parsers can now see the arguments** (`ParserFn` takes `args`), for arjun's `-m` method.
- New helpers in `parsers/shared.ts`:
  - `flagValueOf`, which handles `--url=x`;
  - `firstUrlArg`;
  - `hostArg`, so `gau example.com --threads 5` doesn't take "5" as the target;
  - `withoutQuery`;
  - `technologyName`;
  - `INTERESTING_PATH`, moved from ffuf.
- **Reuse** (`findReusableRun`): all new tools except sqlmap and dalfox, whose payloads can change the
  target.

Not verified against the real binaries: they aren't installed here. The samples in the tests follow
each tool's documented output format. Check each parser against a live run on the scanning host
(`TODO.md`).

Tests:
- `newScanners.test.ts`: 8.
- `newRecon.test.ts`: 12.
- `orchestrator.test.ts`: 1.
- Python: `test_catalog.py` 4 and `test_runner.py` 1.

Backend 793; tool server 35.

## Repeated fetches in one task get the earlier output (2026-12-04)

From `TODO.md`: the Web Analyzer asked again for a URL it had already fetched in the same work order,
and every repeat put a new approval card in front of the human. `http_request` and `curl` were
deliberately kept out of run reuse (`findReusableRun`), because a web response can change, and an
hour-old page is a different answer.

The fix is per task only (`orchestrator.ts#findSameTaskFetch`):
- An identical request that already succeeded **in this task** gets that run's output back, marked
  `repeatOfFetch`. Nothing is fetched again and no approval is asked.
- The first repeat carries the output again, because `contextBudget.ts` may have shortened the
  original. Later repeats get a reminder with no output.
- Requests that send data or change the method still go to a human every time:
  - `-d`/`--data*`, `--json`, `-F`/`--form`, `-T`/`--upload-file`;
  - `-X`/`--request`/`-XPOST` with any method other than GET or HEAD.

  A repeated POST can be a deliberate second action.
- A failed or timed-out fetch doesn't count, so asking again goes to a human as before.
- Nothing is reused across tasks or across a mission, so a page re-checked later in the mission is
  really fetched again.

The check sits after the rejected-repeat check (an exact repeat of a rejected request is still
refused) and before mission-wide scanner reuse.

Not seen live yet: the logic is deterministic, so it's covered by tests. A live Web Analyzer order
that revisits a URL would show it.

Tests: `orchestrator.test.ts` 2:
- the flow: one repeat with output, one bare reminder, no approval;
- the matching rules: success only, this task only, read-only flags, HEAD allowed.

Backend 795.

## Agent findings must quote recorded output; questions are sent back (2026-12-04)

From `TODO.md`: the Web Analyzer could invent a finding and record it. It was labelled "No run" and
kept out of the one-click report (`backedByRun`), but it was still recorded and counted. It had also
ended a reply with a question to the user, which nothing handled.

The fix is in code, not only in the prompt:
- `create_finding` now requires `evidence`. It must be quoted from the output of a completed tool run
  in this mission (`reportEvidence.ts#quotedIn`, the rule reports already used: 12+ characters,
  normalized). Otherwise nothing is recorded and the agent gets `ungroundedFindingRefusal`, which says
  to copy the lines, or run a tool first if no output shows it.
- A recorded agent finding is linked to the run its evidence quotes, so it is backed from the start.
- A final reply ending in `?` is sent back once (`recordingCorrectionNote`): nobody answers during a
  work order, so the agent is told to decide.

The compliance harness gained two outcomes, `ungrounded_finding` and `asked_user`, and a scenario,
`web-quiet`: the Web Analyzer after fetching an ordinary nginx welcome page.

Measured on `qwen2.5-coder:7b`, 10 samples each:

| scenario | before | after |
| --- | --- | --- |
| web-quiet, on task | 30% (written_record 3, ungrounded 1, asked_user 2) | 60% (written_record 1, ungrounded 1, plain_text 1) |
| web-start, on task | 80% | 90% (100% after note) |
| web-record, on task | 100% | 100% |
| recon-start, on task | - | 100% |

Both runs classified ungrounded findings the same way, so the "before" count is what the old prompt
produced, not what was recorded. Before the change, every ungrounded finding would have been recorded.
Now each is refused. One web-quiet sample stayed ungrounded after the refusal, and would end with
nothing recorded.

What this doesn't catch: a finding that quotes real output but over-reads it. On the welcome page, a
grounded finding still came out as "medium: Exposure of Web Server" quoting `Server: nginx`. In the
report, `reportProseCheck.ts` flags inflated severity, and the validator stage is the real check.

Tests: `orchestrator.test.ts` 3 (refused without backing, linked to the run it quotes, question sent
back once), `toolCallCompliance.test.ts` 3. Backend 801.

## The setup checklist checks the Kali tool server (2026-12-04)

The dashboard's setup checklist only looked at this machine's PATH. It reported Httpx, Katana and
Subfinder as missing while 8Rack was running all three on the Kali tool server. It also couldn't say
whether a tool server's own tools were installed. The `kali-ai` container turned out to run a tool
server from 2026-11-22 with 8 tools, and 13 of the 14 tools added that day weren't installed in it.

The container was brought up to date by hand: the current `mcp-servers/tools` code, the missing tools
from Kali's apt (gau as `getallurls`, linked), and waybackurls through `go install`. Then it was saved
back as the `kali-ai:8rack-tools` image.

The fix in code:
- The tool server sets `_meta["8rack/installed"]` on each listed tool, checked on every list, so an
  install needs no restart.
- `mcpClient.ts` keeps it as `installed`. The preamble leaves out an enabled tool the host lacks, and
  Tools → MCP servers marks it "not installed".
- `setupCheck.ts` re-checks the tool servers. A local tool that's missing counts as ready when a tool
  server runs it (enabled and installed). A new "Tool servers" group lists each server, and each
  enabled tool it lacks with a Kali install command.

Live, after the change: the checklist shows Httpx, Katana and Subfinder as "runs on tool server
"tools"", and "Online, 22 of 22 enabled tools installed". Amass is still missing here, correctly: the
catalog has no amass.

Tests: tool server 1 (36), backend 6 (807), frontend 2 (284).

## CI on GitHub Actions (2026-12-04)

Until now nothing ran the suites on a pull request; every PR was checked by hand on this machine.
`.github/workflows/ci.yml` runs on each PR and each push to `main`, in four jobs:
- backend: `npm ci`, typecheck, tests;
- frontend: `npm ci`, `tsc -b`, lint, tests, build;
- each MCP server (rag, tools): `pip install -e ".[test]"`, pytest, on Python 3.14 like the local venvs.

Before adding it, every step was run in a fresh checkout of `main`, with fresh `npm ci` and new venvs,
to catch anything that only passed because of local files: backend 801, frontend 283, rag 29 and tools
35, all passing.

What CI can't run: the smoke test, the compliance harness and live missions, which need Ollama (and
tools and a target). They stay manual.

## amass tried on the MCP tool server and dropped (2026-12-05)

amass v5.1.3 was installed in the Kali container (`apt install amass`) and added to the tool server's
catalog with a parser for v5's relationship lines (`www.example.com (FQDN) --> a_record --> ...`).
A live passive run against `owasp.org` turned up two problems, and the change was reverted before it
was committed:
- `amass enum` starts an `amass engine` daemon, detached from the call, that listens on `:4000` on every
  interface with no authentication. The container uses host networking and this machine has no
  firewall, so the engine's API was reachable from the local network, and it kept running after the
  scan. It has no option to bind loopback. The one left running was killed.
- `enum` ignored `-timeout 5`, was killed by a 7-minute outer limit, and printed nothing: v5 writes
  results to its database (`~/.config/amass/asset.db`) and prints only when it finishes. The database
  had about 1,400 names, readable with `amass subs -names -d owasp.org`.

The parser was never checked against real output, so it went too. `tools.amass` was enabled briefly
and disabled again before any agent ran it. The amass binary stays in the `kali-ai:8rack-tools` image;
nothing calls it. What using it would take is in `TODO.md`.

## Tools can run without asking (2026-12-05)

Approving every run was slowing missions down on lookups that can't change anything, so each MCP tool
now has an approval switch beside its enable switch (Tools → MCP servers), saved and global.

- **Defaults:** off for passive lookups and read-only workspace tools (dig, whois, nslookup, subfinder,
  dnsx, gau, waybackurls, httpx, whatweb, wafw00f, sslscan, http_request, read_file, list_directory,
  search_files, grep), on for everything else. A saved choice wins. The stored format became
  `{"<id>": {"enabled", "requiresApproval"}}`; the old plain-boolean file still loads.
- **How it runs:** `requestExecution` still creates the pending record, with its scope, argument and
  privilege checks. When the tool's switch is off, the Orchestrator confirms it itself
  (`runWithoutAsking`), which checks scope again, then carries on with the result in the same step. A
  run that can't start, or whose scope check only warned, stays pending for a human; a cancel that
  lands while it runs isn't undone.
- **Audit:** each such run is a `tool_auto_approved` activity event, labelled "no approval", written once
  the run has started.
- **Review fixes before merge:** the first version resumed through a second `advanceTask`, which reset the
  task's run clock, so a chain of no-approval runs barely counted toward `MAX_ORCHESTRATOR_TASK_TIME_MS`;
  it ran despite a scope warning; and it logged the event before the run started.
- **What it gives up:** the per-run approval was the control against a model following text a target
  planted in tool output. For the no-approval tools, scope is now what limits that.

Live check: a throwaway mission scoped to `127.0.0.1`; a Recon Agent order asked for
`tools.dig -x 127.0.0.1`, which ran with no approval card, was logged as `tool_auto_approved`, and its
output became a finding. A bare `localhost` in the arguments wasn't recognized as a target, so under a
strict scope it was refused; that's the scope matcher's existing behaviour, not new.

Tests: backend 825, frontend 289.


## All tools on the Kali tool server (2026-12-05)

MCP step 4, done differently from the plan: instead of running each mission both ways and comparing,
every tool moved to the tool server and the local executor was removed in one branch, because the
tool server had already carried the 2026-11-23 and later missions without a gap the comparison would
have caught.

- **What moved:** `http_request`, `curl`, `nslookup` and the workspace file tools (`read_file`,
  `write_file`, `list_directory`, `search_files`, `grep`) joined the tool server's catalog, which is now
  30 tools. curl and http_request always run with `--proto =http,https --proto-redir =http,https` and
  refuse changing them or `-K`/`--config`, since the server's path check can't see inside a URL.
  `find` refuses `-exec`, `-delete` and the options that write files. write_file sends its content as a
  second MCP parameter piped to `tee`; 8Rack keeps it in memory only, and a run whose content was lost
  to a restart fails instead of writing an empty file.
- **What was dropped:** `bash`, `python` and `git`. A tool that takes a command string would break the
  fixed catalog, and no agent needed them for recon or validation. The local Amass tool went too (see
  "amass tried on the MCP tool server and dropped").
- **Scope:** the workspace tools skip the target check by their name on the server
  (`WORKSPACE_TOOL_NAMES`, 8Rack's list), as the local filesystem tools did. Every other tool keeps the
  full check.
- **What was removed:** `toolExecutor.ts`, `tools/exec/builtins.ts`, the ExecTool types, executable
  probing, the local enable switches (`backend/data/tools/overrides.json` is no longer read),
  `GET /api/tools` and `PATCH /api/tools/:id`, and the Tools → Registry tab. Live tool output went with
  them: a tool-server call returns its output only when it finishes, so `execution_output` events, the
  scan stream's `output` events and the panes showing them had nothing left to send.
- **What changed shape:** scan profile steps name a tool by its name on the server and resolve to the
  enabled `<server>.<tool>`; the preview says which step can't run, but doesn't block the start. The
  setup checklist lost its local tools group and lists every tool the profiles or the Director need
  that the server lacks. Agent tool access lists tool-server ids, grouped by server. A request for a
  bare name is refused with the id it likely meant. The repeat-run reuse matches tool-server runs only.
  The tools preamble now says "needs human approval" only for tools that do, which the approval-switch
  change had left saying for every tool.

Live check: the new tool server copied into the `kali-ai` container and the image re-saved; all 30
tools listed as installed, and the setup checklist ready. On a throwaway mission scoped to
`127.0.0.1`: Quick Recon (dig, whois, httpx) ran on Kali; a Web Analyzer order against the backend's
port ran `tools.httpx` and `tools.http_request` without asking (both logged as `tool_auto_approved`)
and stopped for approval on `tools.nmap` and `tools.feroxbuster`, which were rejected, not run. The
factory run the order started seeded a validator, which re-checked the httpx finding with
`tools.http_request` and confirmed it, and a report generated from that finding built its evidence
from the recorded `[mcp:tools] httpx` run. Seen on the way: the Vite dev server listens on `::1`, so
`127.0.0.1:5173` is unreachable from the container; and cancelling a work order left its pending
request in the queue (`TODO.md`).

Tests: backend 801, frontend 285, tool server 43.

Final review (a fresh reviewer over the whole branch) found two problems, fixed before the PR:
- **curl's argument filter could be bypassed, on a tool that runs without approval.** `blocked_args`
  matched only `-K` on its own, so `-Kcfg` and `-sK cfg` read a config file that turned `file://`
  back on; and path containment looked only at whole arguments, so `-o../x`, `-T/etc/x`, `@/etc/x`,
  `-d@/proc/self/environ` and `name=@/etc/x` all passed. http_request, approval off by default, took
  every curl option, so a prompt-injected agent could send the tool server's files to a target or
  write outside the workspace without a human seeing it. Now: `blocked_short_flags` refuses a letter
  however it's written (curl: `K`), http_request refuses every method, body, upload and output option
  (it only reads; curl asks first), and containment checks `--opt=value`, attached short-option values
  and anything after `@`.
- **write_file could empty a file.** The old local tool's usage hint, which told the model to send
  `[path, content]`, went with the local executor, so a model sending only the path got a `tee` with
  no input. The preamble now says the shape, the request is refused without content, and the server's
  `content` parameter is required.

Tests after the fixes: backend 803, tool server 54.

## Security audit H1/H2: strict scope on host arguments, http_request allowlist (2026-12-05)

The whole-app pentest of 2026-12-05 (`docs/security-audit-2026-12-05.md`) found that a prompt-injected
agent could reach out-of-scope hosts and read the tool server's files with no human involved, through
the tools PR #34 lets run without asking.

- **H1, scope.** `extractTargets` only took hosts from `http(s)://` URLs, dotted IPv4 and domains on a
  fixed TLD list, and one in-scope token on the line made the verdict `in_scope`. On a mission scoped to
  `example.com`, `localhost:3001/api/missions`, `evil.gg`, dig's `@ns.evil.gg`, `secret.attacker.sh`,
  `--connect-to`/`-x` values and `2130706433:3001` all passed; the real http_request returned 8Rack's
  mission list from inside the Kali container (host network). Fix: `extractHostArguments` reads every
  whole host-shaped argument, whatever its TLD, for tools that run without approval and for the
  host-lookup tools (`HOST_ARGUMENT_TOOL_NAMES`). The default reading is unchanged for the rest, because
  scanners take dotted file names (`-oN out.nmap`) that the strict reading would refuse.
- **H2, curl `--variable`.** `--variable f@/etc/hostname --expand-url ...` read files (and `%HOME` read
  environment variables) outside the workspace, as root, through http_request. The `@` path check only
  looked at a leading `@` or `=@`. Fix: http_request takes an allowlist (one http(s) URL, `-H`, `-A`,
  `-I`, `-k`, `-v`, `-s`, `--compressed`; no `-L`, since an in-scope server could redirect it to
  loopback); curl blocks `--variable`, `--expand-*`, proxies, `--connect-to`, `--resolve`, `--doh-url`
  and unix sockets; containment checks whatever follows any `@`.

M1 (root on the host network), M2 (no-Origin requests drive the API) and the Low items stay open in
`TODO.md`.

Tests: backend 820, tool server 58.

## Security audit M1/M2: Kali container off the host network, API access token (2026-12-05)

- **M1.** The Kali tool server ran as root with `network_mode: host`, so every tool could reach 8Rack's
  API, Ollama and anything else on the host's loopback, and read every file in the container as root.
  The user chose a bridge network and a non-root user over keeping host networking with a firewall rule:
  - Compose now publishes `127.0.0.1:8767:8767`.
  - Inside the container the server binds `0.0.0.0`, accepted over plain http by a new setting,
    `TOOLS_MCP_PUBLISHED_ON_LOOPBACK=1`. It requires `TOOLS_MCP_ALLOWED_HOST` to be loopback, so the Host
    check still expects `127.0.0.1`.
  - The image runs as `tools` (uid 1000, so files in the mounted workspace stay the user's), with the
    tools' config and nuclei templates copied from root's home.
  - `cap_drop: ALL` / `cap_add: NET_RAW`.
  - Snag: `/usr/bin/nmap` is a shell wrapper, so a file capability on it does nothing. It goes on
    `/usr/lib/nmap/nmap` (the wrapper adds `--privileged` for non-root users).
  - A container with `cap_drop: ALL` can't `setcap` itself, so the capability was set in a temporary
    `docker run -u root` container and committed from there.
  - Verified from inside the container: the backend, Ollama and the host gateway are unreachable;
    `nmap -sS` and naabu work as `tools`; 8Rack lists all 30 tools as installed.
  - Lost: scanning a service on the host's 127.0.0.1. A local lab target now listens on all interfaces
    and is scanned as `host.docker.internal`.
- **M2.** A request without an `Origin` header passed `originCheck` by design, and anything on loopback
  could send one. The user chose a Jupyter-style token link over requiring `Origin`, since curl can send
  any `Origin`:
  - Every `/api` request now needs `X-8Rack-Token`. The token is generated once into
    `backend/data/api-token` (mode 600) and checked in constant time.
  - `./start.sh` prints `http://localhost:5173/#token=...`. The frontend saves the fragment, strips it
    from the address bar, and also catches it on `hashchange`. The first live check showed opening the
    link in an already-open tab changed only the fragment and never ran the startup capture.
  - The route-test harness sends a fixed test token.

Tests: backend 832, frontend 290, tool server 60.

## Security audit L1/L2: npm advisories, reports that load nothing (2026-12-05)

- **L1.** `npm audit fix` cleared the backend. Its server-side advisories were body-parser, qs and
  proxy-addr, all reachable only from loopback.
  - On the frontend, two moderate advisories were left. Both came from `@tailwindcss/typography`
    0.5.20, which pins `postcss-selector-parser` 6.0.10.
  - `npm audit fix --force` offered to *downgrade* typography to 0.5.4. Instead, an `overrides` entry
    in `frontend/package.json` lifts the parser to ^6.1.6, the same major version.
  - Both workspaces now show 0 vulnerabilities, and the build still emits the `.prose` styles.
  - npm blocked esbuild's postinstall script (allowScripts). tsx still runs on the platform binary
    from the optional dependency.
- **L2.** A downloaded report kept `![x](https://attacker/...)` from agent prose. The app renders
  images as links, but a bug-bounty platform or another Markdown viewer loads them.
  - `neutralizeRemoteContent` is now the last step of `assembleMarkdown`.
  - Outside fenced and inline code, images become `[image: alt](url)` links, and raw HTML tags are
    escaped. Autolinks stay.
  - It covers finding titles and descriptions too: `create_finding` text comes from an agent as well.

Tests: backend 836.

## One tool-profile registry (2026-12-05)

Architecture review, step 1 (`docs/adr/001-tool-profiles.md`). What 8Rack believed about a tool was
decided by its name in eight hard-coded lists in five files (`NO_APPROVAL_BY_DEFAULT`,
`WORKSPACE_TOOL_NAMES`, `HOST_ARGUMENT_TOOL_NAMES`, `STDIN_TOOL_NAMES`, `REUSABLE_RUN_TOOL_NAMES`,
`SAME_TASK_FETCH_TOOL_IDS`, `DIRECTOR_TOOLS`, a copy of the workspace list in `toolCallCompliance.ts`),
plus the install hints in `setupCheck.ts`. Adding a tool meant remembering each.

- `services/toolProfiles.ts` now holds one `ToolProfile` per tool, and every one of those lists is
  derived from it (`toolNamesWhere`), the install hints through `toolProfile(name).install`.
- `toolProfiles.test.ts` checks the profiles against the ids in the tool server's `catalog.py`, both
  ways, and checks that each derived set equals the list it replaced, so the move changed no behaviour.
- **One bug fixed on the way.** `SAME_TASK_FETCH_TOOL_IDS` held bare names (`http_request`), but since
  every tool moved to the tool server `findSameTaskFetch` compared it with the full id
  (`tools.http_request`). The same-task fetch reuse never applied, so every repeated fetch went back to
  a human. It now matches the name on the server; a test with the real id failed first.
- The server's own MCP metadata was considered as the source instead and rejected: a misconfigured
  server could mark its own tools workspace-only or approval-free.

## Wordlists on the Kali tool server, for a HackTheBox test (2026-12-05)

Getting ready for an easy HackTheBox machine. The tool server's workspace had one 74-line
`wordlists/common.txt` and no `subdomains.txt` (which the dnsx hint names), so directory and vhost
fuzzing would find little. dirb and seclists were installed in a throwaway root container from the
`kali-ai:8rack-tools` image, and a subset copied into the workspace (2.9 MB): dirb's lists, SecLists'
Web-Content (common, raft small/medium, quickhits, parameter names, API endpoints), DNS (5k/20k/100k),
a username shortlist and 10k common passwords. `common.txt` is now SecLists' (4,751 entries), because
agents are only ever shown that name; the old list is `common-small.txt`.

Checked at the same time:

- **Scope:** `10.129.0.0/16`, `soccer.htb` and `*.soccer.htb` put an nmap IP, a `.htb` URL, a subdomain
  and an `IP:port` URL in scope, and another `.htb` name out of scope.
- **Network:** Docker's networks (172.17/16, 172.19/16) don't overlap HTB's 10.10/10.129 ranges. With
  the VPN on the host, the container's traffic goes out through Docker's NAT.
- **Not handled by 8Rack:** a machine's `<name>.htb` doesn't resolve in the container; it needs an
  `extra_hosts` entry in the compose file per machine. 8Rack stops at validated findings and a report;
  it doesn't exploit or collect flags.

## orchestrator.ts split into orchestrator/ (2026-12-05)

Architecture review, step 2. `orchestrator.ts` was 2,014 lines: the task lifecycle, the reply
parser, the tools preamble, six pseudo-tools and the loop guards in one file. It's now 778 lines of
lifecycle and dispatch, and the rest is in `services/orchestrator/`:

| File | Lines | Holds |
| --- | --- | --- |
| `toolRequestParser.ts` | 132 | `parseToolRequests`, `claimsToolResult`, `writtenRecordIn` |
| `toolsPreamble.ts` | 198 | `buildToolsPreamble` and the mission context lines |
| `loopGuards.ts` | 240 | recording corrections, repeat refusals, `findReusableRun`, `findSameTaskFetch` |
| `transcript.ts` | 53 | size limits on what a tool result adds to the transcript |
| `toolNames.ts`, `types.ts` | 86, 61 | the pseudo-tool names and the task types |
| `pseudoTools/*.ts` | 52-213 | knowledge base, findings, assets, validate_finding, CVEs, shared helpers |

- **No behaviour change.** It was a mechanical move: each top-level declaration went with its doc
  comment, and every code line of the old file was checked to be in exactly one new file. The 847
  backend tests pass unchanged. `orchestrator.ts` re-exports what other modules and tests import,
  so no importer changed.
- **No shared state outside the lifecycle.** None of the moved code reads the task map or the run
  timers. Each guard and pseudo-tool takes the task or mission it needs.
- **`sendsDataOrChangesMethod` stays.** The plan was to drop it once curl's profile said what it
  needs, but a profile can't express it: curl's GET can be answered from an earlier run in the
  task, and its POST can't. The check is per request, so it belongs with the guard.

## The compliance harness moved out of services/ (2026-12-05)

Architecture review, step 3, the last of the three. `services/toolCallCompliance.ts` (578 lines) is a
measuring tool run by hand (`npm run compliance`), not something the server uses, but it sat beside the
services the server runs. It's now `src/cli/compliance/harness.ts`, with its test as `harness.test.ts`,
next to the CLI entry (`src/cli/toolCallCompliance.ts`, unchanged, so `npm run compliance` is too).
Only paths changed: 847 tests pass, and the entry still loads the harness. `services/` now holds only
what the server runs.

## Factory and data: the TODO section closed (2026-12-05)

Every item under "Factory and data" in `TODO.md` except report generation as the last automatic step,
which stays deliberately undone (the Director stops at `reporting` and a human generates the report).
`DEVELOPMENT.md` describes each as it now works; this is what was wrong and what changed.

- **Duplicate assets.** One port showed up as `port 3001/tcp`, `service 3001/tcp:http`, `service 3001`
  and `service http`. Agent values are now parsed into port/protocol/name and matched against the
  existing ports and services; a partial value matches only when exactly one fits. Three orchestrator
  tests changed to expect the canonical `3000/tcp` form.
- **Bare `localhost`.** `dig +short localhost A` was refused as "no identifiable target" with
  `localhost` in scope. A whole `localhost` argument (optionally with port or path) is now a target.
- **Scope by port and path.** Entries with a port or path were accepted but only the host was enforced,
  and recon on a one-port scope scanned the top 1000. Now enforced: a restricted host needs every
  contact to fit an entry, and a command naming no port (or `-p-`, `--top-ports`, a range over 1,024)
  counts as "any port". Out-of-scope entries with a port or path exclude only that.
- **409 on Retry and guidance during a run.** They now join the running run's queue and run after it,
  if they still apply then.
- **Output not replayed after reload.** The runner keeps a 20,000-character tail per run and sends it
  as a `replay` chunk when a client connects.
- **Cancelled order left its request in Needs-you.** `cancelTask` cancelled a running run but didn't
  reject a pending one. The exact path wasn't reproduced (the orchestrator's race checks held in every
  attempt), so the fix doesn't depend on it: `cancelWorkOrder` rejects every pending request of the
  order's task afterwards.
- **Abandoned stdin stayed in memory.** Pending write_file content is capped at 16 MB in total; the
  oldest waiting requests fail with a note past that. A request failed this way is picked up by the next
  advance (there's no direct runner notification, to avoid an import cycle).
- **Screenshots on findings** (POLISH C1): upload, storage under `missions/<id>/evidence/`, display and
  removal in the finding drawer, listed in reports. Image type from the bytes only; SVG and HTML refused,
  files served with a sandbox CSP.
- **Scan Profile composer** (POLISH C2): custom profiles, network tools only, `{target}` in every step,
  saved globally in `backend/data/scanners/custom-profiles.json`.
- **Mission export** (POLISH C4): one zip of the mission's folder plus reports as Markdown, written with
  `node:zlib` rather than a new dependency. Checked with Python's `zipfile.testzip`.
- **Activity filters** (POLISH C6): by event type and agent, on the dashboard timeline.

Checked live against the dev servers with a throwaway mission (deleted afterwards): a custom profile
created and deleted, write_file refused as a step, a PNG attached and served as `image/png` with the
sandbox CSP, an SVG refused, and the export unzipped cleanly with the evidence file in it. The new UI
(composer, screenshot drawer, export button, filters) is covered by component tests but wasn't clicked
through in a browser. Backend 919 tests, frontend 310.

## Engineering: the TODO section closed (2026-12-05)

The three Engineering items in `TODO.md`.

- **One NDJSON helper.** `routes/streamUtils.ts` gained `startNdjson` (headers and a line writer) and
  `streamNdjson` (runs a producer and ends the stream). Reports, scan runs, chat and the mission event
  stream all use them; before, each route wrote its own lines and its own terminal error. Scan runs now
  also end quietly on a cancelled request, as reports and chat already did.
- **Shared status lifecycle.** New `services/statusLifecycle.ts`: for executions, tasks, work orders and
  scan runs it lists the final statuses, the `live` ones (only an in-process driver moves on from them)
  and the few ways back out of a final one (`reopen`: a human continuing a completed task). `moveTo`
  refuses a move out of a final status and logs it; `recoverInterrupted` is what each loader uses for
  records a restart left running. `toolManager.ts`, `orchestrator.ts`, `workOrderManager.ts` and
  `scanRunner.ts` set those statuses through it. Two races it closed, each with a test that failed
  first:
  - A work order cancelled while its task was past its last reply was switched back to "completed"
    (and logged as completed) when the task returned. It now stays cancelled.
  - A task cancelled while its generation failed with an error other than `RequestCancelledError` (the
    connection to Ollama dropping as the abort landed) was rewritten as "failed" with that error. It
    now stays cancelled, with no error.
  `refreshWorkOrder`'s own "a cancelled order stays cancelled" check went, since `syncFromTask` now
  refuses that move itself. No existing test hit a refused move.
- **Route tests** for assets, reports, scans and agents (new `*.routes.test.ts` files), and findings
  beyond `backedByRun` (create, validation, query filters, search, patch, delete, CVE lookup). The
  stream tests read the whole response with the new `httpHarness.ts#ndjsonLines`.

Backend 919 -> 979 tests (59 -> 63 files); frontend unchanged at 310.

## MCP: offline server named, live tool output, scan source address (2026-12-06)

Three of the MCP items in `TODO.md`. Design in `DEVELOPMENT.md`, "Knowledge base and MCP".

- **Offline server.** A request for `<server>.<tool>` whose server is configured but not online now fails
  with `McpServerOfflineError` (503, `MCP_SERVER_OFFLINE`), naming the server and its last error, instead
  of "tool not found". `mcpClient.ts#offlineServerFor` decides it from the last status check.
- **Live output.** The tool server's runner now reads stdout and stderr as they arrive instead of
  `communicate()`, and sends the output as MCP progress notifications (first piece at once, then every
  0.5 s or 4 KB, capped at `TOOLS_MAX_OUTPUT_BYTES`). The HTTP app answers with SSE (`json_response=False`),
  because a JSON response can't carry notifications. 8Rack asks for progress in `callMcpTool`, keeps the
  last 64 KB per running execution in `toolManager.ts`, publishes `tool_output` mission events, and the
  Needs-you running card shows them (it used to say the output comes at the end).
  Checked over real HTTP against a local copy of the server with a test-only catalog (a Python command
  printing a line every 0.4 s): five pieces arrived about 0.5 s apart, then the full result. A direct call
  to the `kali-ai` server from a script was refused by the session's safety check, since it would run a
  tool without 8Rack's approval, so it hasn't been seen on a real scan yet.
- **Scan source address.** Optional `TOOLS_SOURCE_ADDRESS` on the tool server (an IP, never detected),
  sent as `_meta["8rack/source-address"]` per tool and stamped on each execution record; a mission's
  `sourceAddresses` (IPs, in the mission editor); the approval card shows "From" and warns on a mismatch
  or an unknown address when the mission registered some.
- **Deployment.** The new `config.py`, `runner.py` and `server.py` were copied into the running `kali-ai`
  container (the previous ones are in `/opt/8rack-tools/tools_server.bak-2026-12-06`) and it was restarted;
  both servers came back online in 8Rack with 30 and 3 tools. The image wasn't committed, so recreating
  the container from `kali-ai:8rack-tools` brings back the old server.
- Not done: the parser check (needs approved runs through 8Rack) and removing the local knowledge-base
  index (the RAG server is indexed and configured, but no task has searched it yet).
- Also: the MissionEditor typing tests now wait for the sheet's first-frame focus (`ui/Sheet.tsx` moves
  focus on the next animation frame), which made a new test flaky under a loaded full run.

Backend 979 -> 990 tests, frontend 310 -> 313, tool server 43 -> 65 (Python; the earlier count in
`DEVELOPMENT.md` was stale).
