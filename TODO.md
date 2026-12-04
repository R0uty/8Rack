# 8Rack - TODO

Open work only. Each item was re-checked against the code on 2026-11-21, when this list replaced the old
`TODO.md`, `POLISH.md`, `rework.md` and `PLAN.md`. Those are kept as they were in `docs/history/`,
together with how every closed item was fixed. When you finish an item, delete it here and note the
design change in `DEVELOPMENT.md` if there is one.

## Agent behaviour (seen in live runs)

These are what an operator notices most. All were seen on `qwen2.5-coder:7b`, the 2026-11-21 run at
16k context included.

- [ ] **Repeated `http_request` still asks every time.** The Web Analyzer asked again for a URL it had
      already fetched in the same order. `http_request` is deliberately not reused, because a web
      response can change between requests. A per-task "you already fetched this" note, like the one for
      rejected repeats, might be enough.
- [ ] **The Web Analyzer can still invent a finding and record it.** It's labelled "No run" and kept
      out of the dashboard's report (`backedByRun`), but it is still recorded and counted. The Web
      Analyzer also ended a reply with a question to the user, which nothing handles. A stricter Web
      Analyzer prompt may help.
- [ ] **The prose check is pattern-based.** `reportProseCheck.ts` catches invented CVEs, IPs and target
      URLs, "confirmed" on unconfirmed findings, cited output on unbacked ones and inflated severity. It
      flags rather than fixes. Paraphrased overstatement ("this lets anyone take over the server") gets
      through. A second pass that asks the model to rewrite flagged sentences is possible, if live runs
      show the flags are common.
- [ ] **Report remediation loses code blocks.** Sanitizing removes all of them, real config snippets
      included. Accepted for now: a lost snippet costs less than invented scan output.
- [ ] **The one-click report can include both findings of a same-place pair.** The drawer says when
      two findings are at the same place (`sameLocationAs`), but the dashboard's report takes every backed
      confirmed finding. A pair the validator didn't settle as a duplicate is reported twice, unless a
      human deselects one.

## Factory and data

- [ ] **Duplicate assets under different names.** One port showed up as `port 3001/tcp`,
      `service 3001/tcp:http`, `service 3001` and `service http`. Normalize agent `upsert_asset` values
      against the parser-recorded port/service assets.
- [ ] **Scope by port and path.** Scope entries with a port or path are accepted, but only the host is
      enforced. The editor warns on each such line. Seen live: with rules naming one port, recon scanned
      the top 1000.
- [ ] **Retry and guidance get a 409 while a run is going**, instead of queueing behind it.
- [ ] **Tool output printed before a page reload isn't replayed.** Keep a server-side tail per running
      execution and send it when a client connects.
- [ ] **Abandoned `pending_confirmation` executions keep their stdin in memory**
      (`toolManager.ts#pendingStdin`) until the mission is deleted or the backend restarts. A large
      `write_file` payload stays resident.
- [ ] **Binary evidence (screenshots)** on findings (POLISH C1): an upload endpoint and a storage
      directory under the mission.
- [ ] **A Scan Profile composer** (POLISH C2). The four profiles are hardcoded in
      `scanners/builtins.ts`.
- [ ] **Mission export**: a zip of the mission's files and evidence, for archiving or submission
      (POLISH C4).
- [ ] **Activity timeline filters**, by event type and agent (POLISH C6).
- [ ] **Report generation as the last automatic step:** deliberately not done. The Director stops at
      `reporting` and a human generates the report. Revisit only if that changes.

## MCP (step 4 and what step 3 left)

Design and reasoning: `DEVELOPMENT.md`, "Knowledge base and MCP", and in full in
`docs/history/development-3-mcp-and-review.md` ("Planned: MCP servers as the tool and RAG providers").

- [ ] **Check the fourteen new tool-server parsers against real runs.** The tools are nikto, sqlmap,
      dalfox, wpscan, naabu, dnsx, gau, waybackurls, whatweb, wafw00f, feroxbuster, gobuster, arjun and
      sslscan. Their tests use samples in each tool's documented format, because none of the binaries is
      installed on the 8Rack machine. Run each once on the scanning host against the local test target
      and fix any line the parser misses. Watch dalfox's PoC brackets and arjun's result lines, which
      change between versions.
- [ ] **Local or MCP per tool.** Step 3 put each MCP tool beside the local one as its own
      `<server>.<tool>` catalog entry; the setting that picks one execution path for a tool wasn't
      built. Decide whether step 4's comparison needs it, or whether agents' `execTools` allowlists are
      enough to point a mission at one side. Seen 2026-11-23: mission rules saying "use the `tools.*`
      tools" were followed by recon and the Web Analyzer but not by validators, which used local
      `nmap` and `http_request` (the tool server has no `http_request`).
- [ ] **Live output for MCP runs.** An MCP tool's output arrives only when the call ends; local runs
      stream it to the approval card.
- [ ] **Scan source IP.** Record the scanning host's address on each mission (some programs require
      registered source IPs) and show it on the approval card.
- [ ] **Server unreachable.** A run whose connection drops already settles as failed, and Tools → MCP
      servers shows the server's error. Still missing: a request for a tool on an offline server fails
      as "tool not found" (its tools leave the registry) instead of saying the server is offline.
- [ ] **4. Compare, then remove the local executor.** Run the same mission both ways; remove
      `toolExecutor.ts` execution only once findings, assets and reports match.
- [ ] **Remove the local knowledge-base index** (`ragIndex.ts`, `backend/data/rag/`, the `ollama.ts`
      embedding call) once the RAG server has been used for real, so there's one implementation.
- [ ] **Later, separately:** consider Ollama's native tool-calling for MCP tools instead of the
      plain-text convention.

## Engineering

- [ ] **Route tests for the rest:** assets, reports, scans and agents, and findings beyond
      `backedByRun` (missions, work orders and tools have them; use `test-utils/httpHarness.ts`).
- [ ] **One NDJSON helper.** `routes/reports.ts`, `routes/scanners.ts` and `routes/missions.ts` (events)
      each write their own lines and terminal error; `streamUtils.ts#pipeNdjsonStream` covers only chat.
- [ ] **A shared status-transition helper.** Each service settles its own statuses. That's where most
      race and stuck-`running` bugs came from, and why startup repair exists in several places.
- [ ] **`InvalidToolArgumentsError` shows `WORKSPACE_ROOT`'s absolute path** to any caller. It's a
      local-only app, so the impact is low.

## Security notes (accepted, not fixed)

- [ ] **Prompt injection is reduced, not solved.** Target-controlled text reaches agent transcripts and
      the report prompt. Report prompts mark finding data as untrusted, and Markdown doesn't load
      remote images, but a local model can still follow injected text. The approval gate on every
      real tool run is the control that matters.
- [ ] **No authentication.** Safety rests on listening on 127.0.0.1 plus the host and origin checks.
      Anything that changes that (binding to a LAN address, a reverse proxy) needs real auth first,
      since `POST/PUT /api/agents` can rewrite an agent's prompt and tool list.

## Not yet seen live (tests only)

- [ ] The Work Orders transcript (Inspect) on a real order, adding a finding by hand, and bulk status
      change.
- [ ] Context-budget shortening. A 16k mission hasn't come close to the limit; it would take a longer
      mission or a smaller `OLLAMA_NUM_CTX`.

## Local environment (this machine, not the code)

- [ ] `katana`, `subfinder` and `amass` aren't installed, and `/usr/bin/httpx` is the Python tool, not
      ProjectDiscovery's. The setup checklist has the install commands.
