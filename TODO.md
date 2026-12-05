# 8Rack - TODO

Open work only. Each item was re-checked against the code on 2026-11-21, when this list replaced the old
`TODO.md`, `POLISH.md`, `rework.md` and `PLAN.md`. Those are kept as they were in `docs/history/`,
together with how every closed item was fixed. When you finish an item, delete it here and note the
design change in `DEVELOPMENT.md` if there is one.

## Security (audit of 2026-12-05)

Details, proof and fixes are in `docs/security-audit-2026-12-05.md`. H1 and H2 are fixed (see
`docs/history/development-3-mcp-and-review.md`).

- [ ] **M1: the Kali container runs as root on the host network.** Add an unprivileged user and a bridge
      network (publish 8767 on loopback), or firewall loopback from inside the container.
- [ ] **M2: no-Origin requests drive the whole API.** Add a per-run secret header on state-changing
      routes, or require `Origin` on non-GET requests.
- [ ] **L1: npm audit advisories** (body-parser, qs, proxy-addr in the server; the rest dev tooling).
- [ ] **L2: downloaded reports keep agent-chosen image URLs.** Rewrite images to links in agent-written
      sections.
- [ ] **Run `pip-audit` on both MCP servers** (not installed; not covered by the audit).

## Agent behaviour (seen in live runs)

These are what an operator notices most. All were seen on `qwen2.5-coder:7b`, the 2026-11-21 run at
16k context included.

- [ ] **The prose check is pattern-based.** `reportProseCheck.ts` catches invented CVEs, IPs and target
      URLs, "confirmed" on unconfirmed findings, cited output on unbacked ones and inflated severity. It
      flags rather than fixes. Paraphrased overstatement ("this lets anyone take over the server") gets
      through. A second pass that asks the model to rewrite flagged sentences is possible, if live runs
      show the flags are common.
- [ ] **Report remediation loses code blocks.** Sanitizing removes all of them, real config snippets
      included. Accepted for now: a lost snippet costs less than invented scan output.

## Factory and data

- [ ] **Duplicate assets under different names.** One port showed up as `port 3001/tcp`,
      `service 3001/tcp:http`, `service 3001` and `service http`. Normalize agent `upsert_asset` values
      against the parser-recorded port/service assets.
- [ ] **A bare `localhost` isn't a target to the scope matcher.** With `localhost` in scope, `dig +short
      localhost A` was refused as "no identifiable target" (2026-12-05); `127.0.0.1` works.
- [ ] **Scope by port and path.** Scope entries with a port or path are accepted, but only the host is
      enforced. The editor warns on each such line. Seen live: with rules naming one port, recon scanned
      the top 1000.
- [ ] **Retry and guidance get a 409 while a run is going**, instead of queueing behind it.
- [ ] **Model output printed before a page reload isn't replayed.** Keep a server-side tail per
      running work order and send it when a client connects.
- [ ] **Cancelling a work order leaves its pending tool request in the Needs-you queue** (seen
      2026-12-05: a cancelled order's `nmap` stayed `pending_confirmation` until rejected by hand).
      `cancelTask` cancels a running run but doesn't reject a pending one.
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

## MCP (what's left after step 4)

Design and reasoning: `DEVELOPMENT.md`, "Knowledge base and MCP", and in full in
`docs/history/development-3-mcp-and-review.md` ("Planned: MCP servers as the tool and RAG providers").

- [ ] **Check the fourteen new tool-server parsers against real runs.** The tools are nikto, sqlmap,
      dalfox, wpscan, naabu, dnsx, gau, waybackurls, whatweb, wafw00f, feroxbuster, gobuster, arjun and
      sslscan. Their tests use samples in each tool's documented format, because none of the binaries is
      installed on the 8Rack machine. Run each once on the scanning host against the local test target
      and fix any line the parser misses. Watch dalfox's PoC brackets and arjun's result lines, which
      change between versions.
- [ ] **Live output for tool runs.** A tool-server call returns its output only when it ends, so a
      long scan shows nothing until then (the live-output plumbing went with the local executor).
- [ ] **Scan source IP.** Record the scanning host's address on each mission (some programs require
      registered source IPs) and show it on the approval card.
- [ ] **Server unreachable.** A run whose connection drops already settles as failed, and Tools → MCP
      servers shows the server's error. Still missing: a request for a tool on an offline server fails
      as "tool not found" (its tools leave the registry) instead of saying the server is offline.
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

## Security notes (accepted, not fixed)

- [ ] **Prompt injection is reduced, not solved.** Target-controlled text reaches agent transcripts and
      the report prompt. Report prompts mark finding data as untrusted, and Markdown doesn't load
      remote images, but a local model can still follow injected text. The approval gate on every
      real tool run is the control that matters, and tools whose approval switch is off don't have it:
      scope is what holds them to the mission's targets.
- [ ] **No authentication.** Safety rests on listening on 127.0.0.1 plus the host and origin checks.
      Anything that changes that (binding to a LAN address, a reverse proxy) needs real auth first,
      since `POST/PUT /api/agents` can rewrite an agent's prompt and tool list.

## Not yet seen live (tests only)

- [ ] The Work Orders transcript (Inspect) on a real order, adding a finding by hand, and bulk status
      change.
- [ ] Context-budget shortening. A 16k mission hasn't come close to the limit; it would take a longer
      mission or a smaller `OLLAMA_NUM_CTX`.

## Local environment (this machine, not the code)

- [ ] amass isn't usable yet, here or on the Kali tool server. Tried on 2026-12-05 with amass v5.1.3
      (the Kali package, now installed in the `kali-ai:8rack-tools` image) and dropped:
  - **It exposes a service.** `amass enum` starts an `amass engine` daemon that listens on `:4000`
    on every interface, with no authentication and no option to bind loopback, and it keeps running
    after the scan. With the container on host networking (or amass installed here), anyone on the
    local network can read the results and start scans from this machine's address.
  - **8Rack gets no output.** `enum` ignored `-timeout 5` and was still running after 7 minutes, and it
    prints nothing until it finishes; the names it had found were only in its database
    (`amass subs -names -d <domain>` reads them).
  - The local Amass tool and the "Subdomain Discovery" amass step were removed with the local
    executor (2026-12-05); amass isn't in the tool server's catalog.

  Using it would need the engine kept off the network (a firewall rule for 4000, or a container on
  its own network), a run that stops on time and then reads the database, and a parser checked
  against real v5 output.
