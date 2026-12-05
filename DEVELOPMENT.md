# 8Rack - Development notes

How 8Rack works today and why it is built this way: the things you can't easily tell from reading the
code. `CLAUDE.md` is the file map and the commands, `README.md` covers running the app, and `TODO.md` is
the open work.

How each piece came to be - the build notes, audits, live runs and plans, as they were written - is in
[`docs/history/`](docs/history/README.md). Its index lists every old section heading of this file, so a
reference like "see DEVELOPMENT.md's Security scanners section" in an old comment or note still leads
somewhere. This file was rewritten from those notes on 2026-11-21; where it and the history disagree,
this file is current.

## State (2026-11-21)

- Backend 990 tests, frontend 313 (2026-12-06), the RAG server 29 and the tool server 65 (Python). Both typechecks
  are clean, and oxlint reports only warnings that were already there.
- Last full live run: 2026-11-21, a throwaway mission against `127.0.0.1` on `qwen2.5-coder:7b` with a
  16k context window. It ran to idle with 7 work orders, 6 tool runs and 5 confirmed findings. The
  problems it showed are in `TODO.md`.
- **Every tool runs on the tool server** (`mcp-servers/tools/`, in a Kali container here) since
  2026-12-05; the local executor is gone. That day's live check ran a scan profile and two work orders
  on it, through a finding, its validation and a report, all on `tools.*` runs.
- Scope by port and path, screenshot evidence, mission export and custom scan profiles were added on
  2026-12-05 ("Factory and data" in `docs/history/development-3-mcp-and-review.md`).

## The shape of a mission run

1. A human creates a **mission** with scope, out-of-scope entries and rules of engagement
   (`MissionEditor`). Without scope, nothing that targets a host can run.
2. **Advance** (`POST /api/missions/:id/factory/advance`) starts a run on the server
   (`missionRunner.ts`) and returns at once. There's one run per mission; a second Advance gets a 409. A Retry or a guidance
   note sent while a run is going waits its turn in that run instead (see "Runs, events and attention").
3. The **Factory Director** (`factoryDirector.ts`) looks at the mission's assets, findings and work
   orders, and seeds the next **work orders** by fixed rules (below). It starts each one, chaining on
   until something needs a human or there's nothing left.
4. A work order runs an **orchestrator task** (`orchestrator.ts`): the agent replies, the reply is parsed
   for tool requests, and each real tool request becomes a `pending_confirmation` execution. The task
   pauses there.
5. A human **approves or rejects** the request in the dashboard's Needs-you queue (a tool whose approval
   switch is off is confirmed by the Orchestrator instead, see "Safety model"). Approving calls the tool
   server (`toolManager.ts#runMcpRecord`). When it settles, the run **resumes by itself**
   (`missionRunner.resumeAfterExecution`): no second Advance is needed.
6. Tool output is **parsed into findings** (`parsers/`, `findingsManager.ts`), and findings of the right
   types become **assets** (`assetManager.ts`). Agents can also record findings and assets directly
   through pseudo-tools.
7. Each unsettled finding gets a **validation** work order for the Vulnerability Validator, which
   records a verdict with `validate_finding`.
8. When nothing is left, the mission moves to `reporting`. A human selects findings and generates a
   **report** (`reportManager.ts`). The Director never generates one itself.

Everything above writes to `backend/data/missions/<id>/`. The browser follows along through one event
stream per mission (`GET /api/missions/:id/events`), so closing the tab doesn't affect the run.

## Safety model

8Rack runs real scanners and shell commands that an LLM asks for. Everything here exists to keep a human
in control of what runs and against what.

- **No accounts, so it listens on 127.0.0.1 only** (`HOST`), and every `/api` request carries an
  access token. Web pages are stopped by `middleware/hostCheck.ts`, which rejects unexpected `Host`
  headers (DNS rebinding), and `originCheck.ts`, which rejects POSTs from foreign origins with a 403.
  Other programs on this machine can send any `Host` or `Origin`, so `requireApiToken.ts` refuses any
  `/api` request, reads included, without the `X-8Rack-Token` header (401 `API_TOKEN_REQUIRED`).
  The token is made once and kept in `backend/data/api-token` (gitignored, mode 600,
  `services/apiToken.ts`). `./start.sh` prints `http://localhost:5173/#token=...`; the frontend saves
  the fragment in localStorage, takes it out of the address bar, and `apiFetch` sends it. It's a
  fragment so it never reaches a server or a log. A link opened in a tab already showing 8Rack is caught
  on `hashchange`. `/health` stays open. This was the audit's M2 (2026-12-05): a tool on the old
  host-network tool server could read the whole API.
  `securityHeaders.ts` adds a strict CSP, `nosniff`, `X-Frame-Options: DENY` and related headers.
- **A tool run needs a human's confirmation unless that tool's approval switch is off.**
  `requestExecution` only creates a `pending_confirmation` record; `confirmExecution` is the only thing
  that calls the tool server. Each tool has an approval switch (added 2026-12-05, see "Knowledge base
  and MCP"):
  - **Off by default** for passive lookups and read-only workspace tools
    (`approvalByDefault: false` in `toolProfiles.ts`, read as `mcpClient.ts#NO_APPROVAL_BY_DEFAULT`: dig, whois, nslookup, subfinder, dnsx, gau, waybackurls,
    httpx, whatweb, wafw00f, sslscan, http_request, read_file, list_directory, search_files, grep);
    **on** for everything else.
  - With it off, the Orchestrator confirms the run itself (`orchestrator.ts#runWithoutAsking`) and
    carries on with the result. The record still comes from `requestExecution`, so scope, argument and
    privilege checks run, and `confirmExecution` checks scope again. A run that can't start (the
    concurrency cap), or whose scope check only warned instead of passing (mission not loadable, or no
    target under no allowlist; `confirmExecution`'s `refuseScopeWarning`), stays pending for a human.
    The continuation runs inside the same step, so its time and tool calls count toward the task's caps.
  - Each such run is logged as a `tool_auto_approved` activity event ("no approval" in the timeline),
    once it has started.
  - The cost: a model following injected text can run those tools without a human seeing the request
    first. Scope is what still holds them to the mission's targets.

  The
  pseudo-tools (`create_finding`, `upsert_asset`, `validate_finding`, `query_findings`, `lookup_cves`,
  `search_knowledge_base`) skip confirmation because they only read or write 8Rack's own records. A
  confirm called twice, or a reject that lands during a confirm, can't run the tool twice or after
  rejection.
- **The one exception is Scan Profiles** (`scanRunner.ts`, Tools → Scans). These are fixed chains of
  tool-server tools with no agent involved. A step names a tool by its name on the server (`dig`), and
  the runner uses the enabled `<server>.<tool>` with that name; the preview says which step can't run
  (disabled, not installed, no tool server online), and such a step fails on its own without stopping
  the rest. The human reviews every resolved command in the preview and
  approves the chain once. Each step still goes through `requestExecution`/`confirmExecution`, so scope
  and argument checks apply step by step. Nothing a model wrote runs without a per-call approval.
  Besides the four built-ins (`scanners/builtins.ts`, `builtin: true`), a human can compose **custom
  profiles** in Tools → Scans (`scanProfileStore.ts`, saved in `backend/data/scanners/custom-profiles.json`,
  gitignored). A step may only use a tool whose profile is `kind: "network"` (never write_file or the other
  workspace tools), must put `{target}` in an argument, and a profile has at most 10 steps. The composer
  splits each step's argument line like a shell (`frontend/src/lib/shellArgs.ts`), but nothing ever runs
  through a shell. Built-ins can't be edited or deleted.
- **Scope is checked at request time and again at confirm time** (`checkExecutionScope`, using
  `scopeMatcher.ts`). Targets are pulled out of the arguments: hosts, IPs, CIDRs and URLs, with the
  mission's own TLDs recognized, trailing dots trimmed, and IPv4-mapped IPv6 compared as IPv4. The
  default reading only trusts a fixed list of TLDs, so dotted file names in a scanner's arguments aren't
  taken for hosts. A tool that runs without approval, and the host-lookup tools (`hostArguments` in `toolProfiles.ts`:
  curl, http_request, dig, nslookup, whois), get the strict reading as well
  (`scopeMatcher.ts#extractHostArguments`): every whole argument shaped like a host is one, whatever its
  TLD - `localhost`, `evil.gg`, dig's `@ns.evil.gg`, curl's bare `host:port/path` and a decimal IPv4
  with a port. A bare `localhost` argument (with or without a port or path) is a target under either
  reading, so `dig localhost` with `localhost` in scope isn't refused for naming no target. Before this (audit of 2026-12-05, H1), a no-approval http_request reached 8Rack's own
  API on a mission scoped to `example.com`. A target outside scope gets a 403 and a `scope_blocked` activity event. A command with no identifiable target is
  refused under a scope allowlist, unless the tool's profile is `kind: "workspace"`
  (read_file, write_file, list_directory, search_files, grep: they only touch the tool server's
  workspace). That list is 8Rack's, not the server's.
- **Ports and paths in scope entries are enforced** (`scopeMatcher.ts#portAndPathOffences`). Only an
  explicitly written port (`http://10.10.11.5:8080`, `10.10.11.5:8080`) or a path below `/`
  (`https://app.test/api`) restricts. A host is restricted when every scope entry that matches it has a
  port or path; each place the command reaches on that host must then fit one of those entries:
  - a URL argument reaches its port (80/443 by default) and path, and a path matches by whole segments
    (`/api` allows `/api/v1`, not `/apiv2`);
  - a `host:port` argument reaches that port;
  - a bare host reaches the ports named by `-p`/`--ports`/`-port`/`--port` (and their `-pN`/`--x=` forms).
    No port flag, `-p-`, `--top-ports` or a range wider than 1,024 ports counts as "any port", which a
    port-restricted host refuses: seen live, recon on a one-port scope scanned the top 1000.

  An out-of-scope entry with a port or path excludes only that port or path; a host-only one excludes
  the whole host as before. The refusal names the place and what scope allows, e.g. "10.10.11.5 (no port
  named) - scope allows only port 80 on this host". The mission editor shows each line's meaning
  ("port 80 only", "/api and below") instead of the old "isn't enforced" warning.
- **Processes run on the tool server, never here.** It runs a fixed catalog with an argument list,
  never a shell string, confines path arguments to its own workspace, applies each tool's timeout and
  an output cap, and kills the whole process group on timeout or when 8Rack drops the call (see
  `mcp-servers/tools/README.md`). 8Rack refuses `sudo`/`su`/`doas`/`pkexec`/`setsid` wherever they
  appear as a word, caps concurrent calls (`MAX_CONCURRENT_EXECUTIONS`, default 5), cancels in-flight
  calls on Cancel and on shutdown, and caps any one call at `MCP_TOOL_TIMEOUT_MS`. write_file's content
  is never stored: the record shows its byte count, and content lost to a restart fails the run rather
  than writing an empty file. Content waiting for an approval is held in memory up to
  `MAX_PENDING_STDIN_BYTES` (16 MB, `toolManager.ts`) across all requests; past that the oldest waiting
  requests fail with a note asking the agent to write it again (the newest is always kept).
- **Paths on disk:** every mission file path goes through `missionStore.ts#missionDir`, which rejects any
  id that isn't UUID-shaped. `writeMissionRecord`/`readMissionRecord` check their subdirectory and
  record id just as strictly. Add new mission-scoped stores through these functions, never a
  hand-built path.
- **Target-controlled text is untrusted.** Tool output, finding evidence and MCP tool descriptions can
  all carry prompt injection. An enabled MCP tool's description (cut to a fixed length) is shown to
  agents in the tools list, so a server can put text in front of a model. Report prompts mark finding data as untrusted. Rendered Markdown never
  loads remote images (they become links), so viewing a report can't make a request to a host an agent
  picked. The report's Markdown itself holds no images or raw HTML either
  (`reportEvidence.ts#neutralizeRemoteContent`), so a downloaded report pasted into a bug-bounty
  platform or another viewer can't either. Report evidence is fenced so it can't open a new section. None of this stops a model from
  *following* injected text. The approval gate is the actual control.
- **Agent configs can be rewritten over the API** (`POST/PUT /api/agents`), including `systemPrompt`
  and `execTools`. The host and origin checks are what stop another site or a LAN client from doing
  that.

## Agents

- One JSON file per agent in `backend/data/agents/`. All eight ship on `qwen2.5-coder:7b`.
  `agentManager.ts` **caches** the list after the first load. A direct file edit takes effect only
  after `POST /api/agents/reload` (the reload button on the Agents page), or a create/update/delete
  through the API.
- `enabled` is the author's switch: a disabled agent isn't listed. Online/offline is computed: is the
  agent's model pulled in Ollama? An enabled agent whose model is missing shows as offline rather than
  failing, and so does every agent when Ollama is down.
- `execTools` is an allowlist of `<server>.<tool>` ids (Agents → edit → "Select specific tools", grouped
  by tool server). It's enforced twice: in the tool list the agent is shown, and again when a request
  arrives. A request for a bare name (`nmap`) is refused with the id it likely meant (`tools.nmap`).
- `validate_finding` is offered to, and accepted from, `vulnerability-validator` only
  (`VALIDATOR_AGENT_ID`, a constant, not a setting). An agent can't validate a finding it created.
- Every agent call sends `num_ctx` (`OLLAMA_NUM_CTX`, default 16384). Ollama's own default is 2048, and
  Ollama doesn't refuse a prompt that's too long: it **drops the beginning**, which is the system
  prompt and tool instructions, and answers anyway. Every mission run before 2026-11-08 ran like that.
  When the prompt fills at least 95% of the window, a warning is logged; that's the only sign Ollama
  gives.

## The orchestrator (one agent's tool loop)

- **Where the code is.** `orchestrator.ts` is the task lifecycle: create, advance, resume, guide,
  cancel, persistence, and the dispatch of each tool request. What it calls is in `orchestrator/`:
  `toolRequestParser.ts` (reading calls out of a reply), `toolsPreamble.ts`, `loopGuards.ts` (every
  guard below that refuses or answers a repeat; each takes the task or mission it checks and keeps no
  state), `transcript.ts` (size limits on tool results), `toolNames.ts`, `types.ts`, and one file per
  pseudo-tool in `pseudoTools/`. Only `orchestrator.ts` holds task state. `orchestrator.ts` re-exports
  the functions other modules and tests use, so they import from one place.
- **Tool calls are plain text.** The tools preamble (`buildToolsPreamble`, appended to the agent's
  system prompt as one system message) lists the tools that are enabled, installed and allowed for this
  agent. It asks for `{"tool": "<id>", "arguments": [...]}` on its own. `parseToolRequests` takes every
  balanced, valid object in the reply, coercing arguments to strings. Ollama's native `tool_calls` was
  tried and removed: the small local models didn't emit the tags their templates need, and no agent
  used it.
- **Several calls in one reply** run in order (`OrchestratorTask.queuedToolCalls`), each real one behind
  its own approval. A rejection, a failure or a human note drops the rest of the queue, because each of
  those changes what the agent should do next.
- **Things that look like calls but aren't:** result-shaped JSON is never treated as a request. A reply
  that only *claims* a result gets a correction instead of becoming the final answer.
- **Findings at the same place** (`findingLocation.ts`). The same resource arrives under different
  types, which the exact ingest dedupe can't join: ffuf's `interesting_file ".env"`, an agent's
  `potential_vulnerability "/.env"`, httpx's `endpoint` URL. `findingLocation` normalizes target and
  value into one place: scheme and trailing slash dropped, bare names joined to the target for
  directory and file types. It only does this for types that name a path. The same place is not the
  same issue, so nothing is merged automatically:
  - The director names confirmed or reported findings at the same place in a validator order's
    objective (`validatorObjective`), with how to record a duplicate.
  - The API adds `sameLocationAs` to every finding (worked out per response, never stored), and the
    details drawer lists them for a human to compare.
- **A duplicate verdict names what it repeats.** `validate_finding` with `"duplicate"` needs the id of
  another finding in the same mission. The id comes from `duplicateOf`, or from the notes when they
  name exactly one such finding (`resolveDuplicateOf`). Without one, the verdict is refused and the
  finding is left alone. It is also refused when the earlier finding is rated below this one (by the
  verdict's own severity, if it gives one) (`duplicateSeverityRefusal`): a higher-rated finding is at
  least partly a different issue, and marking it a duplicate would hide it. The id is stored as `Finding.duplicateOf`,
  and the details drawer links to that finding. Any other verdict, or a human changing the status,
  clears it. A 7b validator had called an exposed `.env` "a duplicate of an existing confirmed finding"
  in 4 of 10 samples when there was no other finding.
- **Recording examples are placeholders** (`EXAMPLE_PLACEHOLDERS`). The `create_finding`, `upsert_asset`
  and `validate_finding` lines in the preamble show their format with `<...>` placeholders, not a
  concrete example. A call whose arguments still carry one is refused, nothing is recorded, and the
  agent is told to fill every field from its own tool output (`copiedExamplePlaceholder`). The old
  concrete example, a reflected XSS on /search?q, was copied word for word into a 7b validator's
  verdict on an exposed `.env` file in 5 of 5 samples. After the change: 0 of 10.
- **Findings and verdicts written instead of recorded** (`recordingCorrection`): a reply that would
  end the task but holds a finding-shaped JSON object (`severity` plus `title` or `type`, also one level
  inside a wrapper such as `{"findings": [...]}`) and no tool call is sent back once. The note says
  nothing was recorded, how to call `create_finding`, and to drop any finding no tool output in the
  task supports. A validator that ends without ever having called `validate_finding` gets the same
  kind of note asking for its verdict. One whose call was refused doesn't, since it was already told
  why. At most `MAX_RECORDING_CORRECTIONS` (2) per task (`task.recordingCorrections`), and they don't
  count as tool calls, so an order that still records nothing keeps its "no tool used" mark. Small
  models wrote findings as markdown JSON (one was an invented XSS), and validators reasoned to a
  verdict and stopped in prose.
- **An agent finding must quote recorded output** (`runCreateFinding`). `evidence` is required, and
  it must appear in the output of a completed tool run in this mission (`reportEvidence.ts#quotedIn`:
  12+ characters, whitespace and terminal codes normalized - the same rule reports use). A finding
  without it is refused with `ungroundedFindingRefusal`, which tells the agent to copy the lines or run
  a tool first. A recorded finding is linked to the run it quotes (`executionIds` and its evidence
  item's `executionId`), so it is `backedByRun` from the start. The Web Analyzer had recorded findings
  no run showed; they were labelled "No run" but still counted.
- **A final reply that ends in a question is sent back once** (`recordingCorrectionNote`): nobody
  answers during a work order, so the note tells the agent to decide - request a tool, record what
  output showed, or finish with a summary. It shares the `MAX_RECORDING_CORRECTIONS` budget.
- **Task states:** `running`, `waiting_confirmation`, `waiting_guidance` (a failed or refused request
  that needs a human note), then `completed` / `failed` / `cancelled` / `max_executions_reached` /
  `max_time_reached`.
- **Caps:** `MAX_ORCHESTRATOR_TOOL_CALLS` (default 20) counts every attempted call, including invalid
  ones, so a model requesting garbage can't loop forever. The record-only calls (`create_finding`,
  `upsert_asset`, `validate_finding`) count against `MAX_ORCHESTRATOR_RECORD_CALLS` (default 60)
  instead (`task.recordCallCount`); otherwise bookkeeping used up a recon order's budget for scans.
  `toolCallCount` stays the total, which is what Work Orders shows. `MAX_ORCHESTRATOR_TASK_TIME_MS` (default
  10 min) counts the agent's own time only (`activeMs`), not time spent waiting on a human. Each
  generation also gets an `AbortSignal.timeout` for whatever budget is left.
- **Loop guards for small models:**
  - An exact repeat of a successful recording call (or a re-sent batch) ends the task as completed.
  - A third identical failed recording call also completes it (`stuckRecordingFailure`), since the real
    work is already done.
  - An exact repeat of a request the human rejected gets a refusal instead of a new approval card. A
    second refused repeat pauses the task for a note.
- **Commands that already ran** (`findReusableRun`): if an agent asks for exactly the same command
  (tool and arguments) as a successful run in this mission from the last 24 hours, it gets that
  run's recorded output, marked `reused`. Nothing runs, so there's no approval card. A second repeat
  in the same task gets a short reminder instead of the output again. This applies only to the
  read-only scanners, by their name on the tool server (`reusableRuns` in `toolProfiles.ts`: nmap, httpx, ffuf,
  katana, nuclei, subfinder, whois, dig, nslookup, nikto, wpscan, naabu, dnsx, gau, waybackurls,
  whatweb, wafw00f, feroxbuster, gobuster, arjun and sslscan). It doesn't apply to curl, `http_request`
  or the workspace tools, whose output can depend on state that changes between runs, or which change
  state themselves. It doesn't apply to sqlmap or dalfox either: they send attack payloads that can
  change the target. Matching is on the `<server>.<tool>` id, so two servers' runs never stand in for
  each other: they scan from different hosts. A run from before 2026-12-05, when tools ran locally,
  never stands in for a tool-server one.
  - Reused runs are kept in `OrchestratorTask.reusedExecutionIds`, and a validator's verdict can rest
    on them.
  - Any change to the arguments, such as a single port, is a new request and goes to a human.
- **Fetches repeated within one task** (`findSameTaskFetch`, `sameTaskFetch` in `toolProfiles.ts`). An
  identical `http_request` or `curl` request, matched by its name on the tool server, that already succeeded in the same task gets that run's output back, marked
  `repeatOfFetch`. Nothing is fetched again and there's no approval card. The first repeat carries the
  output again, because the context budget may have shortened the original; later repeats get a short
  reminder.
  - This works within one task only, never across a mission. A page can change between requests, but
    not meaningfully in the minutes since the agent fetched it.
  - It covers read-only requests only. Anything that sends data or changes the method (`-d`/`--data*`,
    `--json`, `-F`, `-T`, `-X`/`--request` other than GET or HEAD) goes to a human every time, because a
    second POST is a second action.
- **What goes back into the transcript:** tool results pass through `truncateForTranscript`, and
  pseudo-tool results are sent once (no `parsedOutput` copy).
- **Context budget** (`contextBudget.ts`, called from `chatService.ts` on every agent call): if the
  system prompt plus transcript is estimated to exceed `num_ctx` minus room for the reply, older tool
  results are shortened to a 300-character preview, oldest first, until it fits. The objective, every
  assistant turn and human note, and the two newest results always stay whole. Only what is sent
  changes; the stored transcript doesn't. Tokens are estimated at 3 characters each, calibrated from
  Ollama's `prompt_eval_count`. A real mission at 16k has not needed this yet: the largest transcript
  seen was about 2.5k tokens.
- **Persistence:** a task is written after every step, coalesced over 250 ms. A crash loses at most the
  step in flight.

## Work orders and the Factory Director

- A **work order** is one agent, one objective, one optional target. It's backed 1:1 by an orchestrator
  task, so it pauses for approval like any task. Its statuses are coarser than the task's:
  `waiting_guidance` folds into `waiting_approval`, since both mean "needs a human".
- **Seeding rules** (`planSeeds`):
  - No assets yet: one recon order.
  - Each `domain`/`subdomain`/`ip` asset, plus each concrete in-scope host once recon has found
    anything (`withScopeHosts`): one enumeration order for the Web Analyzer, with the known ports and
    services in its objective.
  - Each unsettled finding: one validation order. Its objective asks for one narrow check aimed at
    the finding (`nmap -sV -p <port> <host>`, or `http_request`), not a repeat of a broad scan.

  Seeding is idempotent and rule-based, not an LLM planner, so it's predictable and testable. It's
  capped at `MAX_WORK_ORDERS_PER_ADVANCE` (25) per run.
- **The Director doesn't retry.** A failed or cancelled order stops the chain and stays as a signal for
  a human. **Retry** creates a new order with `retryOf`. The old one then shows as retried and stops
  counting as failed.
- **Mission status moves forward only** (no assets → `recon`, unsettled findings → `investigating`,
  nothing left → `reporting`). The Director never touches a mission a human has put in
  `paused`/`cancelled`/`review`/`completed`. The mission editor offers only the moves the Director
  doesn't make: Pause, Resume, Send to review, Complete, Reopen.
- **No outcome:** an order that completes with zero tool calls is marked `noOutcome` and shown as "no
  tool used". In practice this means the agent wrote prose, or JSON without a `tool` key, instead of
  calling anything.
- `previewAdvance` (`GET .../factory/preview`) runs the same `planSeeds` without side effects. The
  dashboard's "Next:" line comes from it.
- The four agents the Director never seeds (Code Assistant, General Assistant, Output Parser, Planner)
  are reached through the New work order form.

## Runs, events and attention

- `missionRunner.ts` owns the run. Its states are `idle | running | waiting_approval |
  waiting_guidance | blocked`, plus `reason` and `workOrderId`. Run state is **in memory only**: after
  a backend restart it's `idle`, and the next Advance picks up the orders and tasks, which are on disk.
- Stop aborts the generation, and the interrupted order goes back to `pending`. Stop doesn't touch a
  running tool; that has its own Cancel.
- A settled or rejected execution calls `resumeAfterExecution`. If a run is already going, it sets
  `resumeRequested` instead, so the current run does one more pass before it stops.
- Cancelling a work order calls `workOrderCancelled`. If a stopped run was parked on that order, it
  re-settles on any other order still waiting, or goes `idle`. Cancelling settles no tool run, so
  without this the run kept naming the cancelled order as waiting until the next run started.
  `cancelWorkOrder` also rejects every `pending_confirmation` request of the order's task
  (`orchestrator.ts#rejectPendingRequests`), whatever state the task was in, so a cancelled order
  leaves nothing in the Needs-you queue.
- **Retry and guidance queue behind a running run.** `beginRun(missionId, step, queued)` adds the step
  to the run's queue instead of throwing `RunInProgressError`; the run works through the queue after its
  own pass, skipping a step that no longer applies (`stillValid`: the retried order is still pending with
  its dependencies met; the guided order still needs guidance on the same task). The run state carries
  `queuedWorkOrderIds`, and the dashboard says "Next, once this finishes: ...". Advance still gets a 409.
- `missionEvents.ts` is a small pub/sub that `missionStore` can import without a cycle. Every
  `writeMissionJson` publishes `changed` with the store name, gathered over 150 ms per store. The stream
  sends `run_state` first, then `run_state` / `chunk` (tagged with `workOrderId`) / `changed`, plus a
  blank line every 25 s, and `tool_output` (`executionId`, `content`) while a tool runs (see "Live output
  from tool runs" under "Knowledge base and MCP").
- Clients **re-read a list on `changed`** rather than patching it from per-record events. That's simpler,
  and the lists are small.
- **Output is replayed on connect.** The runner keeps the last `RUN_OUTPUT_LIMIT` (20,000) characters
  of the current work order's output (`getRunOutput`). When a client opens the event stream during a
  run, it gets the run state and then one `chunk` with `replay: true`, which replaces the client's
  output instead of appending, so a reloaded page shows what was already printed.
- `missionAttention.ts` (`GET .../attention`) builds the Needs-you queue. Its items:
  - approvals, with the tool's description (from the tool server), 8Rack's cap on the call
    (`MCP_TOOL_TIMEOUT_MS`), targets, objective, and the agent's prose from the asking reply;
  - running tools;
  - orders that need a note, with the error they stopped on;
  - failed orders not yet retried.

## Findings, assets and evidence

- **Findings** come from the parsers (one per recon tool, from raw stdout) and from agents
  (`create_finding`). They're deduplicated per mission; confidence is clamped to 0-1; history is capped
  at 50 entries.
- **Assets** are a real store, not derived from findings. They're deduplicated by
  `(missionId, type, value)`, and port spellings are merged. A `parentId` tree runs
  domain → subdomain → url → port → service. Findings of the right types create assets on ingest.
  Agents add theirs with `upsert_asset`, as `unverified`. Port and service values are normalized
  (`assetManager.ts#parseService`/`findService`): "port 3001/tcp", "3001", "service 3001/tcp:http",
  "http:3001", "3001 (http)" and "http on port 3001/tcp" all mean the same thing. A service is stored as `3001/tcp:http`,
  a port as `3001/tcp`. A partial value ("http", "3001") matches an existing service only when exactly
  one fits, and a later full spelling upgrades the stored value. Seen live: one port appeared as four
  assets.
- **Validation:** a verdict (`confirmed` / `false_positive` / `duplicate`) stores
  `validationExecutionIds`: the completed real runs in that task, plus any earlier run reused for it.
  An agent's `confirmed` is refused while that list is empty (`orchestrator/pseudoTools/validateFinding.ts#runValidateFinding`):
  small models confirmed from a finding's own text, and a confirmation is what puts a finding in a
  report as real. The refusal tells the agent to run a check first or refute the finding instead.
  `false_positive` and `duplicate` are still accepted without a run, and show "Unverified". A human
  status change clears the agent's verdict, and isn't gated.
- **Evidence** stays an array on the finding (each item with its own id and optional
  `executionId`/`agentId`), not a separate store; it's never listed on its own. It's capped at 20 items,
  dropping the oldest, but never a screenshot.
- **Screenshots** (`findingEvidence.ts`): a human attaches an image in the finding's drawer
  (`POST /api/findings/:id/evidence`, the body is the file, `name`/`caption` in the query, 10 MB max,
  20 per finding). The type is decided from the bytes: PNG, JPEG, GIF or WebP only, never SVG or HTML.
  The file goes to `missions/<id>/evidence/<evidenceId>.<ext>` and the finding gets a `screenshot` item
  with `file: {name, contentType, size}`. `GET .../evidence/:evidenceId/file` serves it with nosniff and
  a `sandbox` CSP; the frontend fetches it with the token and shows it from an object URL. Deleting the
  item or the finding removes the file. Reports list screenshots under "### Screenshots" by their path
  in the export, and don't count a caption as an unverified statement.
- **CVE lookup** (`cveLookup.ts`) asks NVD on demand. Outbound HTTP has timeouts everywhere.

## Reports

- **The model writes only the prose:** an executive summary, and each finding's impact and remediation.
  `sanitizeNarrative` removes any code blocks and evidence/reproduction/PoC sections it writes anyway,
  and demotes its headings. That's enforcement, not tidying: small models invented scan output when
  asked for evidence.
- **The finished Markdown loads nothing by itself** (`neutralizeRemoteContent`, the last step of
  `assembleMarkdown`). Outside code, `![alt](url)` becomes `[image: alt](url)` and raw HTML tags are
  escaped (`&lt;img ...`), while `<https://...>` autolinks stay. Fenced and inline code, which holds the
  recorded output, is left exactly as it was. Agent prose, finding titles and descriptions all pass
  through it.
- **8Rack writes the evidence and reproduction** (`reportEvidence.ts`) from the mission's recorded
  executions. Evidence counts as recorded if it is linked to a real execution, or if its text (12+
  characters, terminal codes stripped) appears in a run's output. Anything else goes under "Unverified
  statements", and an "Evidence Check" section counts the findings with no recorded output.
- **Findings no run backs stay out of the one-click report.** Every finding the API returns carries
  `backedByRun` (`reportEvidence.ts#isBackedByRun`, added per response in `routes/findings.ts`, never
  stored). It's true when a run produced or re-observed the finding, a validator's verdict rests on a
  run, or its evidence is found in recorded output. The UI labels the rest "No run". The dashboard's
  "Generate report now" takes only backed confirmed findings and says how many it left out. A human can
  still select one on the Findings page, which warns that the report will mark it as unbacked.
- **Likely repeats stay out of the one-click report too** (`frontend/src/lib/reportSelection.ts`).
  Oldest first, a confirmed finding is left out when one already taken is at the same place
  (`sameLocationAs`) and has the same severity. Without this, a pair the validator didn't settle as a
  duplicate would be reported twice. A finding at the same place with a different severity stays, since it
  is more likely a different issue. This is the same rule as `orchestrator/pseudoTools/validateFinding.ts#duplicateSeverityRefusal`.
  The dashboard says how many it left out, and a human can still select them on the Findings page.
- The prompt states each finding's status and asks for conditional wording when it isn't confirmed.
- **The prose is checked against the findings** (`reportProseCheck.ts#checkProse`, deterministic, no
  extra model call). Each finding's narrative is checked against that finding:
  - a CVE, IP or target-host URL that appears nowhere in the findings or their recorded output;
  - "confirmed"/"exploited" wording on a finding that isn't confirmed;
  - citing scan or tool output on a finding with no recorded output;
  - a severity named above the finding's own.

  The summary is checked for references only. Hedged sentences (if, would, not, needs…) are skipped.
  Links to hosts other than the targets are treated as references and not checked. Flagged sentences
  stay in place. They are listed in a "## Prose Check" section and stored as `Report.proseIssues`. The
  Reports list labels the report "N unsupported statements", and opening it shows a warning.
- Status is `draft / ai_generated / human_review / ready / submitted`, with any-to-any moves through
  PATCH. Generation streams NDJSON and returns 200. The raw stream is replaced by the assembled report
  when it finishes, and only the assembled report is stored.

## Persistence

- Each service keeps a `Map` in memory, writes through to one JSON file per mission
  (`backend/data/missions/<id>/<store>.json`), and is hydrated from disk at startup. Writes are atomic
  (temp file + rename) and queued per file, so quick changes coalesce.
- **Tool output** is in `execution-output/<executionId>.json`, written once when the run settles.
  `executions.json` keeps the record with `outputStored: true` and empty stdout/stderr. An old file with
  output inline still loads; the next write moves the output out.
- **Startup repair:** whatever a dead process left `running` (executions, tasks, work orders, scans) is
  settled with a note. Directories that aren't UUID-shaped or have no `mission.json` are skipped.
- Deleting a mission calls every service's `onMissionDeleted` handler (stopping runs, aborting
  processes, dropping pending writes), so no ghost records survive or recreate the directory.
- `backend/data/missions/` and `backend/data/rag/` are gitignored: they hold target and scope data.
- **Mission export** (`missionExport.ts`, `GET /api/missions/:id/export`, the download button on the
  dashboard): a zip of every regular file in the mission's folder (records, `execution-output/`,
  `evidence/`), each report as `reports/<title>-<id>.md`, and a README, all under one folder named after
  the mission. Links are skipped, so nothing outside the folder gets in. The zip is written by
  `zipWriter.ts` on `node:zlib` (no dependency, no zip64; names are checked so none can unpack outside
  its folder).

## Knowledge base and MCP

- `knowledgeBase.ts` is the only entry point. If `MCP_RAG_SERVER` is set, every search, status and
  reindex goes to that MCP server. Otherwise the built-in `ragIndex.ts` handles them. **There's no
  fallback**: a configured server that's down is an error, not a silent switch to a possibly stale
  local index.
- **The RAG server** (`mcp-servers/rag/`, Python, official MCP SDK) listens on 127.0.0.1 only, requires
  a bearer token of at least 16 characters, and embeds through this machine's Ollama
  (`nomic-embed-text`). It runs here rather than on a scanning host because Ollama has no auth: exposing
  Ollama to reach it would expose model pull, create and delete too.
- **`mcpClient.ts`** connects to the servers in `MCP_SERVERS` (`id=url` entries, the token in
  `MCP_TOKEN_<ID>`, never in the URL). It requires https except for localhost, and follows redirects
  only within the same origin. Tool names and descriptions are untrusted: only safe names are kept,
  with a cap per server and descriptions cut. Each call connects, works and disconnects.
- **The tool server** (`mcp-servers/tools/`, Python) runs every tool 8Rack has, from a fixed catalog,
  not "any command". There is no local executor any more (removed 2026-12-05).
  - recon: nmap, naabu, httpx, subfinder, dnsx, dig, whois, gau, waybackurls, whatweb, wafw00f, katana;
  - content discovery: ffuf, feroxbuster, gobuster, arjun;
  - web scanners: nuclei, nikto, sqlmap, dalfox, wpscan;
  - TLS: sslscan;
  - web and DNS: http_request (one request, headers shown), curl, nslookup;
  - workspace files: read_file, write_file, list_directory, search_files, grep (on the tool server's
    workspace, not this machine's).

  bash, python and git were dropped rather than moved: a tool that takes a command string would break
  the fixed catalog.

  Each tool's `args` parameter is the argv appended after a fixed executable and default arguments.
  The default arguments pin an output format the parser reads, for example wpscan's `--format json`
  and sqlmap's `--batch`. Each one has a parser in `backend/src/parsers/`.
  - **Refused arguments** (`CommandSpec.blocked_args`, checked before anything runs). These are options
    that run code or commands on the scanning host, write files there, or pull data out of the target:
    - sqlmap: `--eval`, `--os-*`, `--file-*`, `--sql-shell`/`--sql-query`, `--dump`/`--dump-all`;
    - naabu: `-nmap-cli`;
    - whatweb: `--custom-plugin`;
    - wpscan: password attacks;
    - dalfox: `server` mode;
    - curl and http_request: `-K`/`--config` (also attached or bundled, as `-Kfile` or `-sK`) and
      changing `--proto`/`--proto-redir`; both always run with `--proto =http,https --proto-redir
      =http,https`, so a `file://` URL can't read the host's disk;
    - curl and http_request also refuse what changes where curl connects or pulls files and environment
      variables into a request: `--variable` and `--expand-*`, `-x`/`--proxy*`, `--preproxy`,
      `--socks*`, `--connect-to`, `--resolve`, `--doh-url` and the unix-socket options;
    - http_request runs without approval by default, so it takes an allowlist rather than a block list
      (`catalog.py#_one_http_url`): exactly one `http://` or `https://` URL, plus `-H`, `-A`, `-I`, `-k`,
      `-v`, `-s` and `--compressed`. No redirects (`-L`): an in-scope server could send the request
      anywhere. A header can't start with `@`. curl, which asks first, takes the rest;
    - search_files (find): `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete` and the `-fprint*`/`-fls`
      options.

    Path containment looks inside arguments too: the value of `--opt=value`, a value attached to a short
    option (`-o../x`) and a file named after any `@` (`@file`, `-d@file`, `name=@file`, `name@file`)
    must all resolve inside the workspace.

    write_file takes a second parameter, `content`, piped to `tee`'s stdin
    (`toolManager.ts#STDIN_TOOL_NAMES`). The content is required on both sides: an agent's write_file
    with no content is refused at request time (it would empty the file), and the preamble tells the
    model the shape, `arguments: [path, content]`.

    A human approves most calls anyway, but a card full of flags is easy to wave through, and none of
    these options is needed to find or show a bug.
  - **The parsers record only what the output shows.** Every vulnerability they record is
    `potential_vulnerability`. Ratings follow how much the output proves:
    - dalfox: `[V]` (seen running in a browser) is high, `[R]` (reflected) is medium, `[G]` is low;
    - sqlmap: only the injection points it identified are recorded, at high;
    - wpscan: a database match on the version is medium.

    gau and waybackurls URLs are info endpoints at confidence 0.4, tagged `archived` and titled
    "Archived URL", since they say what was there, not what is. Static files are skipped, and a run
    records at most 300. Values put the path or URL first, so `findingLocation.ts` compares them with
    ffuf's and the agents' findings at the same place. It runs argv only,
  with a timeout and output caps, confines path-shaped arguments to its own workspace, and kills the
  process group on timeout or disconnect. It returns raw stdout, stderr and exit code, so 8Rack's
  parsers keep working. It binds loopback by default; any other bind must serve HTTPS, directly or
  behind a TLS proxy.
- **Agents call a server's tools through the approval path.** An execution is an `ExecutionRecord`
  with an `mcp: {serverId, toolName}` marker. `requestExecution` parks it at `pending_confirmation`
  (always: the server can't tell an approved call from an unapproved one), and `confirmExecution`
  re-checks scope, then `toolManager.ts#runMcpRecord` calls the server (`mcpClient.ts#callMcpTool`). It
  counts against the concurrency cap, can be cancelled, fires `onStarted` so the confirm route answers
  at once, and settles into history, `execution-output/` and `ingestExecution`. Findings are parsed
  under the tool's own name (`nmap`), not its catalog id. Output isn't streamed; only the final result
  lands. A request for an id no server offers is refused (`ExecToolNotFoundError`), naming the
  `<server>.<tool>` id when the bare name matches one.
- **Scope applies in full**, at request and at confirm time, except for the workspace tools (`kind: "workspace"` in `toolProfiles.ts`: read_file, write_file, list_directory, search_files, grep).
  They only touch the tool server's workspace, so a filename like `notes.example.org.txt` would
  otherwise read as an out-of-scope host. The list is 8Rack's config, never the server's word.
- **What 8Rack believes about each tool is in one place**: `toolProfiles.ts`, one `ToolProfile` per
  name on the tool server (`docs/adr/001-tool-profiles.md`). It holds the approval default, `kind`
  (network or workspace), host arguments, stdin, reusable runs, same-task fetch, whether the Director
  relies on it, and the install hint. Every name-based decision reads it, through `toolProfile(name)` or
  `toolNamesWhere(...)`. A tool with no profile asks first, gets the full scope check and is never
  reused. Adding a tool to the server means a catalog entry in `catalog.py` and a profile here;
  `toolProfiles.test.ts` fails, naming the tool, when one is missing. It's 8Rack's list on purpose: a
  server reports names, never how strictly its tools should be checked.
- **Discovered tools start disabled.** `mcpClient.ts` keeps a registry of callable tools, rebuilt from
  the online servers on every check, and two persisted switches per tool: enabled, and
  `requiresApproval` (see "Safety model" for its defaults). They're stored as
  `{"<id>": {"enabled": true, "requiresApproval": false}}` in `backend/data/mcp/tool-overrides.json`
  (gitignored; an older file with a plain boolean per id still loads), and set with
  `PATCH /api/mcp/tools/:id` `{"enabled"?, "requiresApproval"?}` from Tools → MCP servers. The defaults
  go by the tool's name on the server, so a server could put an active tool under a passive name; the
  server is one the operator configured. The catalog id is `<serverId>.<tool>`, so two servers' `nmap` never collide. Enabled tools
  are listed in `buildToolsPreamble` (which says "needs human approval" only for tools that do), and an
  agent's `execTools` allowlist gates them at listing and at request time. The knowledge-base server's tools are never in the registry and have
  no switch: `knowledgeBase.ts` calls them itself.
- **The tool server says which tools it has installed.** On every tool list it sets
  `_meta["8rack/installed"]` per tool (`server.py#ToolsServer`, the same `resolve_executable` the
  runner uses), so installing a tool there needs no restart. `mcpClient.ts` keeps it as
  `McpToolInfo.installed`. An enabled tool the host says it lacks isn't offered to agents
  (`buildToolsPreamble`): a small model offered it would pick it, and the failed run would pause the
  task. Tools → MCP servers marks it "not installed".
- **The setup checklist checks the tool servers** (`setupCheck.ts`, re-checking the servers on each
  `GET /api/setup`). Each tool server gets a row (online, or why not), plus one row per enabled tool it
  lacks with a Kali install command, plus one per tool the scan profiles or the Factory Director's
  objectives need (`directorUses` in `toolProfiles.ts`: nmap, http_request) that no online server runs enabled: "enable it
  in Tools → MCP servers", or an install command. With no tool server online only the server's own
  row shows; with none configured, one row says to set `MCP_SERVERS`.
- **Two timeouts:** `MCP_REQUEST_TIMEOUT_MS` bounds discovery and the knowledge-base calls,
  `MCP_TOOL_TIMEOUT_MS` (default 15 min) one tool call. The server has its own per-tool timeout too.
- **An offline server is named, not "tool not found".** A server that's down has no tools in the
  registry, so a request for `tools.nmap` used to fail as an unknown tool. `requestExecution` asks
  `mcpClient.ts#offlineServerFor` first: if the id's prefix is a configured server that isn't online, it
  throws `McpServerOfflineError` (503, `MCP_SERVER_OFFLINE`) with the server's last error. The task
  pauses for guidance with that message, like any refused request.
- **Live output from tool runs.** The tool server reads a command's stdout and stderr as they arrive
  (`runner.py#_LiveOutput`) and sends them as MCP progress notifications, each one's `message` a piece of
  output: the first at once, then at most every 0.5 s or 4 KB, capped at `TOOLS_MAX_OUTPUT_BYTES` like
  the result. It answers with SSE (`json_response=False`), since a plain JSON response can't carry
  notifications. The final result is unchanged: stdout and stderr apart, as the parsers need.
  `callMcpTool`'s `onOutput` asks for progress (`onprogress`); `toolManager.ts` keeps the last
  `MAX_LIVE_OUTPUT_CHARS` (64 KB) per running execution (`getLiveOutput`, dropped when it settles) and
  publishes each piece as a `tool_output` mission event. The attention list gives a running item's output
  so far (`liveOutput`), and the Needs-you running card appends the events for its execution. Nothing
  is stored: the result is what's kept.
- **Scan source address.** Some programs only accept scans from registered IPs. The tool server's
  optional `TOOLS_SOURCE_ADDRESS` (an IP; it's never detected, since that would mean asking an outside
  service) goes out as `_meta["8rack/source-address"]` on every tool; `mcpClient.ts` takes it only if it
  is an IP (`McpToolInfo.sourceAddress`), and `requestExecution` stamps it on the record
  (`ExecutionRecord.sourceAddress`). A mission lists the addresses it registered
  (`Mission.sourceAddresses`, IPs only, in the mission editor). The approval card shows "From" and
  warns when the mission lists addresses and the run's isn't one of them, or the server doesn't say
  (`ApprovalItem.source.mismatch`). It warns rather than blocks: the address is the operator's
  statement, not something 8Rack can check.
- **What's left** (`TODO.md`): checking the fourteen newer parsers against real runs, and removing the
  local knowledge-base index. Full reasoning for the plan, and how the local executor was retired, is
  in `docs/history/development-3-mcp-and-review.md`.

## Frontend

- **One current mission**, owned by `App.tsx` (`useSelectedMission`, kept in `localStorage`) and picked
  in the sidebar's `MissionSwitcher`. Every mission-scoped view gets it as a prop. The earlier pattern
  of a picker in every view meant re-picking the mission on seven pages.
- **Views stay mounted** when you switch away, so a running scan keeps streaming.
  `useRefreshOnActivate` re-reads when a view is shown again, and `useRefreshOnChange` re-reads on the
  store's `changed` event. That's why there are no refresh buttons.
- `lib/appNav.ts` is the context any view uses to switch view, open the mission editor, or prefill a
  scan.
- `ui/Notice` is the one way to show an error or notice: critical ones use `role="alert"`, others
  `role="status"`. `ui/EmptyState` gives every empty list a next action. Each view sits in its own
  `ErrorBoundary`.
- The dashboard's activity timeline filters by event type and by agent (`ActivityFeed`; an event's agent
  is its `meta.agentId`, or the agent of its `meta.workOrderId`).
- Browser-only preferences live in `localStorage`: `8rack.selectedMission`, `8rack:theme`,
  `8rack.notifyOnAttention`, and `8rack.setupChecklistHidden`. Nothing that matters to a mission lives in the
  browser.
- **Enums:** the backend's `as const` lists in `types/` are the source. The frontend keeps copies, since
  it can't import the backend at runtime. `frontend/src/types/backendMirror.test.ts` fails on any
  difference.

## Testing

- **CI** (`.github/workflows/ci.yml`, GitHub Actions) runs on every pull request and every push to
  `main`. It covers backend typecheck and tests; frontend `tsc -b`, lint, tests and build; and both MCP
  servers' pytest suites, on Python 3.14. None of these need Ollama, scanning tools or a target. The
  smoke test, the compliance harness and live missions do, so they stay manual.
- `cd backend && npm test`: service tests plus route tests. The route tests use `app.ts#createApp()`
  and `test-utils/httpHarness.ts`, which serves the real app on a random port with the Host and Origin
  the real frontend sends, so the middleware and mount paths are exercised. They mock the service
  layer, so they never touch `backend/data`. Routes for findings, assets, reports, scans and agents
  don't have route tests yet.
- `cd frontend && npm test`: hooks and components with React Testing Library.
- `cd mcp-servers/rag && .venv/bin/python -m pytest`, and the same in `mcp-servers/tools`.
- `cd backend && npm run smoke` (`scripts/smoke-test.mjs`) needs a running backend and Ollama. It
  covers:
  - health, setup, agents and a streamed agent reply;
  - the mission event stream;
  - a work order that asks for a tool, the approval, the run, and the run resuming by itself to a
    final answer.

  It works in a throwaway mission with no scope and deletes it at the end. The only request it ever
  approves is `list_directory` on the workspace root. Anything else is rejected and fails the stage,
  so it never approves a scan on its own. The agent is a real model, so a run where it answers
  without using the tool fails stage 6; run it again before calling that a regression.
- `cd backend && npm run compliance -- [--models a,b] [--samples N] [--scenarios id,id] [--json out.json]
  [--verbose]` (`src/cli/compliance/harness.ts`, with its tests beside it; the entry point is `src/cli/toolCallCompliance.ts`) measures how well a model follows
  the tool-call convention. It needs Ollama, not the backend. It asks for model replies only: no tool
  runs, nothing is recorded, and no mission data is touched.

  Eight scenarios cover the agents the factory runs:
  - `recon-start`, `web-start` and `validator-start` use the Factory Director's own opening objectives
    (`factoryDirector.ts#reconObjective` and its siblings).
  - `web-record` adds a canned `.env` response.
  - `web-quiet` adds an ordinary nginx welcome page, where nothing should be recorded beyond what it
    shows; a further request or a finding quoting it is on task.
  - `validator-verdict` adds a canned query and a reproduction.
  - `validator-duplicate` gives the same `.env` reported twice, and expects `"duplicate"` pointing at the
    first one.
  - `validator-same-place` gives a high issue at the place of a confirmed info listing, and expects any
    verdict but `"duplicate"`.

  Scenarios can check a call's arguments, not just its tool. A `validate_finding` call the orchestrator
  would refuse is answered with the same refusal before the next reply (`missionFindings` stands in for
  the finding store).

  Each sample gets the real tools preamble (`buildToolsPreamble`, with a fixed in-memory mission). The
  reply is classified as one of:
  - `expected_call` or `other_call`;
  - `unoffered_tool`;
  - `copied_example`: arguments carrying one of the preamble's example placeholders
    (`EXAMPLE_PLACEHOLDERS`). The orchestrator refuses such calls; the harness counts them;
  - `ungrounded_finding`: a `create_finding` whose evidence no tool output in the scenario contains
    (the orchestrator refuses it, and the harness replays that refusal);
  - `asked_user`: a plain reply that ends in a question;
  - `written_record`, `claimed_result`, `malformed_call` or `plain_text`.

  When a real task would send the reply back (`orchestrator/loopGuards.ts#recordingCorrectionNote`), the same note
  is sent and the next reply is classified too ("after note"). Per scenario and model it prints the
  share of replies that are on task, on task after the note, well-formed, and the call alone, plus a
  count of each failure. Small samples vary from run to run, so compare a few runs before reading much
  into one.
- **Live checks matter here:** most real bugs in this project were found by running a mission against
  a local target, not by the unit suites. Use a throwaway mission with scope `127.0.0.1` (or a
  `127.0.0.2` server, so nmap can't reach anything else) and delete it afterwards. Tool approvals are
  the human's to give. Tools whose approval switch is off (the passive ones, by default) run as soon
  as an agent asks, so a live check exercises them without anyone approving.

## Development environment notes

- `./start.sh` kills stale dev servers before starting new ones. Its patterns match the `tsx` binary
  path and `tsx/dist/preflight.cjs`, the grandchild that actually binds the port. An orphaned or
  stopped (`T` state) grandchild keeps the port and makes requests hang rather than fail. If requests
  hang, check `ps aux | grep 8Rack` first.
- Edits to `.env` need a backend restart; `tsx watch` doesn't watch it.
- Nothing needs installing on this machine for tools: they all run on the tool server. The setup
  checklist (`GET /api/setup`) reports any the server lacks, with a Kali install command.
- Don't run amass v5 on this machine or in the Kali container as things stand: its
  `amass engine` listens on `:4000` on every interface, unauthenticated, and outlives the scan. See
  the amass item in `TODO.md`. If one is left running, stop it (`ss -ltnp | grep :4000`).
- The MCP tool server (`mcp-servers/tools/`) runs in a Kali container on the same machine, on its own
  Docker network with the port published only on the host's loopback (`127.0.0.1:8767:8767`), as the
  unprivileged `tools` user, with every capability dropped but `NET_RAW` (audit M1, 2026-12-05). Inside,
  it binds `0.0.0.0` with `TOOLS_MCP_PUBLISHED_ON_LOOPBACK=1` and `TOOLS_MCP_ALLOWED_HOST=127.0.0.1`, so
  8Rack still connects over plain http on loopback. Host networking used to let any tool reach 8Rack's
  API and Ollama on 127.0.0.1; now they can't. The cost: a scan of `127.0.0.1` hits the container, and a
  lab target on this machine has to listen on all interfaces and be scanned as `host.docker.internal`.
  nmap's SYN scans keep working through a `cap_net_raw` file capability on `/usr/lib/nmap/nmap` (the
  `/usr/bin/nmap` wrapper passes `--privileged` to a non-root user; `NMAP_PRIVILEGED=1` is set too), and
  naabu's on `/usr/bin/naabu`. Kali packages ProjectDiscovery's httpx as `httpx-toolkit`; link it
  as `/usr/local/bin/httpx` so it wins over the Python `httpx`. The server's workspace is the only one
  tools see; agents ask for wordlists by a relative path (`wordlists/common.txt`), so the lists live
  in it (`/home/yan/DockerCompose/workspace/8rack/wordlists/` on this machine, owned by uid 1000). Since
  2026-12-05 `common.txt` is SecLists' `Discovery/Web-Content/common.txt` (4,751 entries; the old 74-line
  list is `common-small.txt`), `subdomains.txt` is SecLists' top 5,000 subdomains, `dirb/` has dirb's
  lists and `seclists/` a chosen subset (Web-Content raft lists and parameter names, DNS up to 100k,
  usernames, passwords). Both packages were installed in a throwaway root container and copied out;
  the image itself doesn't carry them. Agents are only shown `wordlists/common.txt`, which is why that
  file is the good default. Without the folder, ffuf fails on a missing file. `backend/workspace` (`WORKSPACE_ROOT`) is now only what the built-in knowledge-base
  index reads. The tools preamble tells the agent that tool paths are on the scanning host, relative
  to that server's workspace, and that absolute paths are refused.
- From the Kali container, nothing on this machine's loopback is reachable - not the backend, Vite or
  Ollama. For a local web target, run a server bound to `0.0.0.0` and scope the mission to
  `host.docker.internal`.
- Manual `curl` against the backend needs the token:
  `-H "X-8Rack-Token: $(cat backend/data/api-token)"` (plus `-H "Origin: http://localhost:5173"` on
  POSTs, as before).
- Starting a single work order also starts the mission's factory run, and the Director may seed more
  orders. On a throwaway mission, stop it (`POST /api/missions/:id/factory/stop`) when you're done.
- Once `MCP_RAG_SERVER` is set, knowledge-base search fails whenever the RAG server is down; it doesn't
  fall back to the built-in index. Keep the server running, for example as a systemd user service with
  `WorkingDirectory=mcp-servers/rag` and `ExecStart=.venv/bin/python -m rag_server`. If the repo is on
  a disk that mounts after login, add `Restart=always` and `StartLimitIntervalSec=0` so systemd keeps
  retrying until the disk is mounted. The index survives restarts, so restarting the server doesn't
  need a reindex.
- In a hidden browser pane, screenshots and animations lag badly. Read the DOM before concluding the UI
  is stale.

## Conventions

- **Errors:** throw a domain `Error` subclass from `services/errors.ts` and let
  `middleware/errorHandler.ts` map it to a status and JSON body. Don't build error responses in routes.
- **Validation:** use `routes/validate.ts` (`isOneOf` against the `types/` lists, `isStringArray`).
  There's no schema library on purpose: the bodies are small, and the 400 messages are part of the API.
- **Status codes:** 201 for a create that returns the record. Creates that stream (reports) answer 200.
- **Streaming:** NDJSON, not SSE (an `EventSource` can't send a POST body, and Ollama speaks NDJSON).
  Detect client disconnect with `res.on("close")`, never `req.on("close")`, which fires as soon as the
  body has been read (`streamUtils.ts#abortOnClientDisconnect`). Write a finite stream with
  `streamUtils.ts#streamNdjson`, which decides how a failure ends it: a cancelled request just ends, an
  error before the first line goes to `next` (a real status), and a later one becomes a last
  `{type:"error", error}` line (chat keeps `{error}`). An open-ended stream (mission events) uses
  `startNdjson` for the headers and writer.
- **Statuses:** move an execution, task, work order or scan run with `statusLifecycle.ts#moveTo`, not
  `record.status = ...`. A record in a final status stays there (a late settle is refused and logged),
  so a cancel that lands as a run finishes keeps "cancelled"; `reopen` lists the only ways back out
  (a human continuing a completed task). Each store's loader settles records left in a `live` status
  ("running") through `recoverInterrupted`, since the process driving them died with the old server.
- **Route tests:** every mission-scoped router has one (`routes/*.routes.test.ts`, on
  `test-utils/httpHarness.ts`, with `ndjsonLines` for a finished stream). Mock the service, not the
  router, so the guards and `errorHandler` run as they do in use.
- **Activity:** log named events explicitly with `logActivity` at the point the action happens.
  Mission-level events are logged in the route layer, because `activityLog.ts` imports
  `missionManager.ts`.
- **Docs:** after non-trivial work, update this file where the design changed, and `TODO.md` for what
  was closed or found. Dated narrative belongs in `docs/history/`, not here.
