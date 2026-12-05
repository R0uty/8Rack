# All tools on the Kali tool server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every tool an agent or scan profile can run lives on the Kali MCP tool server; 8Rack no longer starts processes itself.

**Architecture:** The tool server's fixed catalog gains the remaining useful local tools (HTTP, DNS and workspace file tools), with `write_file` taking its content as a separate `content` parameter piped to stdin. 8Rack then points scan profiles, the setup checklist, the attention queue and the compliance harness at `tools.<name>` ids, and finally deletes the local executor (`toolExecutor.ts`, `tools/exec/builtins.ts`, the local branch of `toolManager.ts`, the Tool Registry). bash, python and git are dropped, not moved.

**Tech Stack:** Python 3.11+ / mcp 2.3 (tool server, pytest); Express + TypeScript (Vitest); React + TypeScript (Vitest + RTL).

**Spec:** the user's decisions on 2026-12-05 (this session): all tools on the Kali MCP server; drop bash, python and git; move http_request, curl, nslookup, read_file, write_file, list_directory, search_files and grep to Kali, the file tools working on Kali's workspace; then remove the local executor. `TODO.md` "4. Compare, then remove the local executor" is the step this completes.

## Global Constraints

- The tool server stays a **fixed catalog**: no tool takes a command string, and nothing runs through a shell.
- Path-shaped arguments stay confined to `TOOLS_WORKSPACE_ROOT` on Kali (`runner.py#_assert_args_contained`).
- Scope: MCP tools whose plain name is in `WORKSPACE_TOOL_NAMES` = `read_file`, `write_file`, `list_directory`, `search_files`, `grep` skip the target check (they only touch the Kali workspace). Every other tool keeps the full scope check.
- `write_file` content is never stored in the execution record; the approval card shows a byte count, as today.
- Parsers stay keyed by plain tool name (`parsers/index.ts`), which MCP runs already use.
- Lands after `2026-12-05-tool-approval-switch.md`; new tools get that plan's defaults.

## Review Focus

- `search_files` (find) must refuse `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint`, `-fprint0`, `-fprintf`, `-fls` (Task 1 test).
- `curl`/`http_request` must refuse `-K`/`--config` (reads a config of arbitrary options) and `-o`/`--output` outside the workspace is already caught by path containment; a `file://` URL has no host, so the strict-scope check refuses it (Task 2 test `refuses a file URL for http_request`).
- A `write_file` whose content is lost between request and approval (backend restart) must fail, not write an empty file (Task 2 test).
- Scan profiles whose tool is disabled or not installed on Kali must say which step can't run before the chain starts (Task 3 test).
- With the tool server offline, the setup checklist and the scan preview must say so rather than show "no tools" (Task 3 test).

---

### Task 1: Add the remaining tools to the Kali catalog

**Files:**
- Modify: `mcp-servers/tools/tools_server/catalog.py` (`CommandSpec.stdin_param: str | None = None`; nine entries)
- Modify: `mcp-servers/tools/tools_server/server.py` (handler takes `content: str | None = None` when the spec has `stdin_param`)
- Modify: `mcp-servers/tools/tools_server/runner.py` (`run_command(spec, args, settings, stdin: bytes | None = None)`; `stdin=PIPE` when given, else `DEVNULL`)
- Test: `mcp-servers/tools/tests/test_catalog.py`, `tests/test_runner.py`, `tests/test_server.py`
- Modify: `mcp-servers/tools/README.md` ("What it runs" table: a "Web" and a "Workspace files" row; refused arguments list)

**Interfaces:**
- Produces catalog ids: `http_request` (curl, default args `-s -i --max-time 15`, timeout 20s), `curl` (curl, timeout 60s), `nslookup`, `read_file` (cat), `write_file` (tee, `stdin_param="content"`), `list_directory` (ls, default `-la`), `search_files` (find), `grep` (grep). Blocked args: curl and http_request `-K`, `--config`; find as listed in Review Focus.
- MCP tool schema for `write_file`: `{args: string[], content: string}`.

- [ ] **Step 1: Write the failing tests:** `test_every_moved_tool_is_listed` (the eight ids above in `default_catalog()`); `test_find_cant_run_or_delete` (each blocked find flag refused, `["-name", "*.txt"]` allowed); `test_curl_cant_read_a_config` (`-K x`, `--config=x` refused); `test_write_file_writes_its_content_inside_the_workspace` (runner with `stdin=b"hi"` and args `["notes/a.txt"]` creates the file with `hi`); `test_write_file_refuses_a_path_outside` (`["../x"]` → ToolError); server test `test_write_file_takes_content` (listed input schema has `content`).
- [ ] **Step 2: Run** `cd mcp-servers/tools && .venv/bin/python -m pytest -q` - expect FAIL.
- [ ] **Step 3: Implement** the entries and stdin plumbing. tee needs its target directory to exist; leave that to the caller (an error is fine).
- [ ] **Step 4: Run** pytest - PASS.
- [ ] **Step 5: Commit** `Add HTTP, DNS and workspace file tools to the tool server`.

### Task 2: 8Rack calls the moved tools on Kali

**Files:**
- Modify: `backend/src/services/toolManager.ts` (`requestMcpExecution` accepts `body.stdin` for a tool named `write_file`: keep it in `pendingStdin`, add ` (stdin: N bytes)` to `resolvedCommand`; `runMcpRecord` passes it as `content`; `checkExecutionScope` exempts MCP tools whose plain name is in `WORKSPACE_TOOL_NAMES`)
- Modify: `backend/src/services/mcpClient.ts` (`callTool`/`callMcpTool` take an optional `content` argument)
- Modify: `backend/src/services/orchestrator.ts` (`splitWriteFileContent` applies to any tool whose plain name is `write_file`)
- Test: `backend/src/services/toolManager.test.ts`, `orchestrator.test.ts`

**Interfaces:**
- Produces: `export const WORKSPACE_TOOL_NAMES: ReadonlySet<string>` in `toolManager.ts`; `callMcpTool(serverId, toolName, args, signal?, content?: string)`.

- [ ] **Step 1: Write the failing tests:** `runs tools.write_file with its content and never stores it` (the MCP call receives `content`; the stored record has no content, its command shows the byte count); `fails tools.write_file whose content was lost` (confirm after clearing `pendingStdin` → execution fails with a message, MCP not called); `tools.read_file needs no target under a strict scope`; `refuses a file URL for http_request` (`tools.http_request file:///etc/passwd` → OutOfScopeError); orchestrator `turns a two-element tools.write_file call into path plus content`.
- [ ] **Step 2: Run** `cd backend && npx vitest run src/services/toolManager.test.ts src/services/orchestrator.test.ts` - FAIL.
- [ ] **Step 3: Implement** as listed under Files.
- [ ] **Step 4: Run** the full backend suite and typecheck - PASS.
- [ ] **Step 5: Commit** `Run write_file and the workspace tools on the tool server`.

### Task 3: Point everything at tools.* ids

**Files:**
- Modify: `backend/src/scanners/builtins.ts` (every step's `toolId` → `tools.<name>`; the amass step is removed from "Subdomain Discovery")
- Modify: `backend/src/services/scanRunner.ts` (labels and availability from `listMcpTools()`: a step whose tool isn't listed, enabled and installed is reported in the preview and blocks the start)
- Modify: `backend/src/services/missionAttention.ts` (tool description from `getMcpTool`)
- Modify: `backend/src/services/setupCheck.ts` (drop the local `tools` group; `toolServers` items gain one "missing" item per tool a scan profile or the Director's seeded objectives need that the server doesn't list as enabled and installed, with the Kali install hint)
- Modify: `backend/src/cli/toolCallCompliance.ts` + `backend/src/services/toolCallCompliance.ts` (scenarios expect `tools.http_request`, `tools.nmap` etc.)
- Modify: `backend/src/services/factoryDirector.ts` if any seeded objective names a local tool (`nmap -sV -p`, `http_request`) - name the `tools.` id
- Test: the matching `*.test.ts` files

**Interfaces:**
- Consumes: `listMcpTools()`, `getMcpTool()` from `mcpClient.ts`.

- [ ] **Step 1: Write the failing tests:** scan profile `previews a step whose tool is disabled on the tool server` (preview lists it, start → 409/400 naming it); `previews every step as runnable when the server has them`; setupCheck `reports a needed tool the tool server doesn't have` and `says the tool server is offline instead of listing every tool missing`; missionAttention `describes an MCP tool request from the server's description`; compliance scenario ids updated.
- [ ] **Step 2: Run** them - FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full backend suite and typecheck - PASS.
- [ ] **Step 5: Commit** `Run scan profiles and checks against the tool server`.

### Task 4: Remove the local executor

**Files:**
- Delete: `backend/src/services/toolExecutor.ts`, `backend/src/tools/exec/builtins.ts`, `backend/src/types/execTool.ts` (keep any type still used by execution records, moved into `types/execution.ts`), their tests; `backend/data/tools/` overrides if present
- Modify: `backend/src/services/toolManager.ts` (only the MCP request/confirm/reject/cancel/history paths remain; `registerExecTool`, `listExecTools*`, `setToolEnabled`, executable probing, `LOCAL_ONLY_TOOL_IDS`, local `runRecord` go), `backend/src/index.ts` (no built-in registration), `backend/src/routes/tools.ts` (drop `GET /` and `PATCH /:id`), `backend/src/services/orchestrator.ts` (tools preamble lists MCP tools and pseudo-tools only; `Agent.execTools` keeps filtering by `tools.*` ids), `backend/src/config/env.ts` (`WORKSPACE_ROOT` stays only if the local RAG index still needs it)
- Frontend: delete `ToolRegistry.tsx` + test and its tab in `ToolsView.tsx`; `AgentToolAccess.tsx` lists MCP tool ids; `types/setup.ts` drops `tools`; `SetupChecklist.tsx` drops the local group; `useTools`/`toolsApi.ts` lose the registry calls
- Test: whatever references the removed code is updated or deleted with it

**Interfaces:**
- Consumes: Tasks 1-3. After this task, `requestExecution` with a non-MCP, non-pseudo tool id throws `ExecToolNotFoundError`.

- [ ] **Step 1: Write the failing test:** `refuses a tool that isn't on a tool server` (`requestExecution({tool: "nmap", ...})` → ExecToolNotFoundError naming `tools.nmap` as the likely id).
- [ ] **Step 2: Delete and simplify** as listed; run `npm run typecheck` in backend and `npx tsc -b` in frontend until clean.
- [ ] **Step 3: Run** `cd backend && npm test` and `cd frontend && npm test && npm run lint && npm run build` - PASS.
- [ ] **Step 4: Commit** `Remove the local tool executor`.

### Task 5: Kali, live run, docs, PR

- [ ] **Step 1:** Copy the new `tools_server/` into the `kali-ai` container, restart it (`docker compose restart` in `/home/yan/DockerCompose`), and re-save the image (`docker commit kali-ai kali-ai:8rack-tools`). Check `curl`, `nslookup`, `tee`, `find`, `grep`, `ls`, `cat` are installed there.
- [ ] **Step 2:** Refresh MCP servers; enable the new tools; setup checklist ready.
- [ ] **Step 3:** Throwaway mission against `127.0.0.1` from recon to a generated report: every run is a `tools.*` run, the passive ones ran without asking, findings and assets come out as before.
- [ ] **Step 4:** Docs: `DEVELOPMENT.md` (safety model "Processes" bullet becomes the tool server's; "Knowledge base and MCP" tool list; Testing; dev-environment notes), `CLAUDE.md` (architecture map: `tools/exec/builtins.ts`, `toolExecutor.ts`, the Tool Registry and "~20 built-in ExecTools" go; Tool calling paragraph), `mcp-servers/tools/README.md`, `TODO.md` (remove "4. Compare, then remove the local executor" and "Local or MCP per tool"; amass item's note about the built-in tool), history section "All tools on the Kali tool server (2026-12-05)" + index line.
- [ ] **Step 5:** Commit, push branch `all-tools-on-kali`, open the PR.
