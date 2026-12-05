# Per-tool approval switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each MCP tool gets a saved "Ask before running" switch; a tool with it off runs as soon as an agent asks, with scope still checked.

**Architecture:** The switch is stored beside the existing enable switch in `backend/data/mcp/tool-overrides.json` and stamped on each `McpTool`/`McpToolInfo` as `requiresApproval`. The orchestrator still creates the `pending_confirmation` record through `requestExecution` (so scope, privilege and argument checks run unchanged), then confirms it itself when the tool doesn't require approval and continues the task inline with the result. Tools → MCP servers shows the switch.

**Tech Stack:** Express + TypeScript (Vitest), React + TypeScript (Vitest + RTL).

**Spec:** the user's decisions on 2026-12-05 (this session): per tool, global for every mission, saved; scope checks still apply to every run; tools start with approval OFF only for passive recon.

## Global Constraints

- Applies to MCP tools only. Local ExecTools keep requiring approval (they are removed by the companion plan `2026-12-05-all-tools-on-kali.md`).
- Default `requiresApproval: false` only for tools whose plain name (the part after `<server>.`) is in `NO_APPROVAL_BY_DEFAULT`: `dig`, `whois`, `nslookup`, `subfinder`, `dnsx`, `gau`, `waybackurls`, `httpx`, `whatweb`, `wafw00f`, `sslscan`, `http_request`, `read_file`, `list_directory`, `search_files`, `grep`. Every other tool defaults to `true`. A saved value always wins over the default.
- A discovered tool still starts **disabled**; the approval switch doesn't change that.
- Scope is checked at request time and again at confirm time for every run, approved by a human or not.
- An auto-approved run is logged as activity type `tool_auto_approved`, so the timeline shows nothing ran unseen.
- The overrides file must keep loading the old format (`{"<id>": true}`).

## Review Focus

- A run that auto-confirms while `MAX_CONCURRENT_EXECUTIONS` is reached: confirm throws; the task must stay `waiting_confirmation` with the record pending, so a human can approve it later (Task 2 test `leaves an auto-approved run for a human when it can't start`).
- Cancelling a work order while its auto-approved run is running must cancel the run, not leave it going (Task 2 test `cancelling a task cancels its running auto-approved run`).
- An out-of-scope request for a no-approval tool must still be refused with no run (Task 2 test `refuses an out-of-scope request for a tool that runs without asking`).
- Toggling approval on a tool from an offline server must 404 like the enable switch does (Task 1 route test).
- An old overrides file with plain booleans must keep every tool's enabled state (Task 1 test `reads the old overrides format`).

---

### Task 1: Store and serve the approval switch

**Files:**
- Modify: `backend/src/services/mcpClient.ts` (overrides map, `rebuildToolRegistry`, persist/load, new setter)
- Modify: `backend/src/types/mcp.ts` (`McpToolInfo.requiresApproval: boolean`)
- Modify: `backend/src/routes/mcp.ts` (`PATCH /tools/:id`)
- Test: `backend/src/services/mcpClient.test.ts`, `backend/src/routes/mcp.routes.test.ts` (create if absent, via `test-utils/httpHarness.ts`)

**Interfaces:**
- Produces: `McpTool.requiresApproval: boolean`, `McpToolInfo.requiresApproval: boolean`; `export const NO_APPROVAL_BY_DEFAULT: ReadonlySet<string>`; `export async function setMcpToolApproval(id: string, requiresApproval: boolean): Promise<McpTool>` (throws the same not-found error `setMcpToolEnabled` throws). File format: `{"<id>": {"enabled": boolean, "requiresApproval"?: boolean}}`.
- `PATCH /api/mcp/tools/:id` accepts `{"enabled"?: boolean, "requiresApproval"?: boolean}`, at least one present, else 400 `INVALID_REQUEST`. Returns `{ servers }`.

- [ ] **Step 1: Write the failing tests** in `mcpClient.test.ts`:
  - `defaults passive recon tools to running without approval` - after a refresh listing `dig` and `nmap`, `getMcpTool("tools.dig")!.requiresApproval === false`, `getMcpTool("tools.nmap")!.requiresApproval === true`.
  - `saves the approval switch and keeps it across a reload` - `setMcpToolApproval("tools.nmap", false)`, reload overrides from disk, refresh: `requiresApproval === false`, `enabled` unchanged.
  - `reads the old overrides format` - file `{"tools.nmap": true}` → enabled true, `requiresApproval` true (default).
  - Route test: `PATCH /api/mcp/tools/tools.nmap {"requiresApproval": false}` → 200 and the tool in `servers` has `requiresApproval: false`; `{}` → 400; unknown id → 404.
- [ ] **Step 2: Run** `cd backend && npx vitest run src/services/mcpClient.test.ts src/routes/mcp.routes.test.ts` - expect FAIL.
- [ ] **Step 3: Implement.** Replace `enabledOverrides: Map<string, boolean>` with `Map<string, { enabled?: boolean; requiresApproval?: boolean }>`; the loader accepts a boolean value as `{enabled: value}`. `rebuildToolRegistry` stamps `requiresApproval = override?.requiresApproval ?? !NO_APPROVAL_BY_DEFAULT.has(toolName)` on both the registry tool and the status tool, as it does `enabled`.
- [ ] **Step 4: Run** the same command - expect PASS; then `npm run typecheck`.
- [ ] **Step 5: Commit** `Save a per-tool approval switch for MCP tools`.

### Task 2: Run tools that don't need approval without asking

**Files:**
- Modify: `backend/src/services/orchestrator.ts` (after `requestExecution` in the tool-call path ~line 1655; `cancelTask` ~line 1936)
- Modify: `backend/src/types/missionEvent.ts` (add `"tool_auto_approved"` beside `"scope_blocked"`) and its mirror `frontend/src/types/missionEvent.ts`, so `backendMirror.test.ts` passes
- Test: `backend/src/services/orchestrator.test.ts`

**Interfaces:**
- Consumes: `getMcpTool(id)?.requiresApproval` (Task 1); `confirmExecution(id)`, `cancelExecution(id)` from `toolManager.ts`; `logActivity(missionId, "tool_auto_approved", message, { executionId, tool })`.
- Produces: nothing new for later tasks.

- [ ] **Step 1: Write the failing tests** (mock the MCP call the way the existing MCP orchestrator tests do):
  - `runs a tool that doesn't need approval and continues with its output` - agent asks for `tools.dig` (requiresApproval false); after `advance`, the execution is `completed`, the task's next model call received the tool result, one `tool_auto_approved` activity event exists, and the task is not `waiting_confirmation`.
  - `still asks for a tool that needs approval` - `tools.nmap` → task `waiting_confirmation`, execution `pending_confirmation`, no `tool_auto_approved` event.
  - `refuses an out-of-scope request for a tool that runs without asking` - `tools.dig other.org` on a mission scoped to `example.com` → no execution runs; the task gets the same refusal message as today.
  - `leaves an auto-approved run for a human when it can't start` - `confirmExecution` throws (concurrency cap) → task `waiting_confirmation`, record still `pending_confirmation`.
  - `cancelling a task cancels its running auto-approved run` - cancel while the MCP call is pending → execution ends `cancelled`.
- [ ] **Step 2: Run** `cd backend && npx vitest run src/services/orchestrator.test.ts` - expect FAIL.
- [ ] **Step 3: Implement.** After the task is set to `waiting_confirmation`: if `getMcpTool(record.toolId)?.requiresApproval === false`, log the activity, `await confirmExecution(record.id)`; on success `return resumeTask(task.id, onChunk, signal)`; on a thrown error log a warning and return the task as it is (waiting for a human). In `cancelTask`, if the pending execution is `running`, call `cancelExecution`. Scan profiles and the `/api/tools/request` route are unchanged.
- [ ] **Step 4: Run** the test file, then `npx vitest run` and `npm run typecheck` - all PASS.
- [ ] **Step 5: Commit** `Run tools that don't need approval as soon as an agent asks`.

### Task 3: The switch in Tools → MCP servers

**Files:**
- Modify: `frontend/src/types/mcp.ts`, `frontend/src/services/mcpApi.ts`, `frontend/src/hooks/useMcpServers.ts`, `frontend/src/components/McpServersPanel.tsx`
- Test: `frontend/src/components/McpServersPanel.test.tsx`, `frontend/src/hooks/useMcpServers.test.ts` (if present)

**Interfaces:**
- Consumes: `PATCH /api/mcp/tools/:id {"requiresApproval": boolean}` (Task 1).
- Produces: `setMcpToolApproval(id: string, requiresApproval: boolean): Promise<McpServerStatus[]>` in `mcpApi.ts`; `useMcpServers().toggleApproval(id, requiresApproval)`.

- [ ] **Step 1: Write the failing tests:**
  - `shows whether each enabled tool asks first` - a tool with `requiresApproval: false` shows the pill `runs without asking`; one with `true` shows `asks first`.
  - `switches a tool to run without asking` - click button named `Run nmap without asking` → `toggleApproval("tools.nmap", false)`; on a no-approval tool the button is `Ask before running dig`.
  - The panel note no longer says every call needs approval: it says tools marked "asks first" wait for approval, and scope is checked on every run.
  - The knowledge-base server's tools get no approval switch (same rule as the enable switch).
- [ ] **Step 2: Run** `cd frontend && npx vitest run src/components/McpServersPanel.test.tsx` - expect FAIL.
- [ ] **Step 3: Implement** the pill and button beside the existing enable control, using `StatusPill` and `Button` from `components/ui/`.
- [ ] **Step 4: Run** `npm test`, `npx tsc -b`, `npm run lint` - PASS.
- [ ] **Step 5: Commit** `Show and toggle each MCP tool's approval switch`.

### Task 4: Docs, live check, PR

**Files:** `DEVELOPMENT.md` ("Safety model": the "Every real tool run needs a human's confirmation" bullet becomes per-tool, naming the defaults, the activity event and that scope still applies; "Knowledge base and MCP": "an MCP tool always needs confirmation" goes), `CLAUDE.md` (Tool calling paragraph: "each behind human approval" → per-tool), `docs/history/development-3-mcp-and-review.md` + index line in `docs/history/README.md`, `TODO.md` if anything is left open.

- [ ] **Step 1:** Live: restart the backend, refresh MCP servers, confirm `tools.dig` shows "runs without asking" and `tools.nmap` "asks first"; run a throwaway mission against `127.0.0.1` and confirm a `dig`/`httpx` call ran without an approval card, with a `tool_auto_approved` event, while `nmap` waited.
- [ ] **Step 2:** Write the docs above; history section "Tools can run without asking (2026-12-05)".
- [ ] **Step 3:** Commit, push branch `tool-approval-switch`, open the PR.
