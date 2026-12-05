# ADR-001: One tool-profile registry in the backend

**Status:** Accepted
**Date:** 2026-12-05
**Deciders:** the project owner

## Context

Every tool runs on the MCP tool server (`mcp-servers/tools/`), which reports each tool by name
(`nmap`, `http_request`, ...). What 8Rack believes about a tool was decided by that name, in eight
separate hard-coded lists:

| List | File | Decides |
| --- | --- | --- |
| `NO_APPROVAL_BY_DEFAULT` | `mcpClient.ts` | Runs without approval until a human turns the switch on |
| `WORKSPACE_TOOL_NAMES` | `toolManager.ts` | Only touches the server's workspace, so there's no scope check |
| `HOST_ARGUMENT_TOOL_NAMES` | `toolManager.ts` | Strict scope check, even when a human approves |
| `STDIN_TOOL_NAMES` | `toolManager.ts` | Takes content on stdin (`write_file`) |
| `REUSABLE_RUN_TOOL_NAMES` | `orchestrator.ts` | An identical earlier run can stand in for a new one |
| `SAME_TASK_FETCH_TOOL_IDS` | `orchestrator.ts` | A repeated fetch in one task gets the earlier output |
| `DIRECTOR_TOOLS` | `setupCheck.ts` | The Factory Director's objectives rely on it |
| `WORKSPACE_TOOLS` (a copy) | `toolCallCompliance.ts` | Same as `WORKSPACE_TOOL_NAMES` |

The install hints in `setupCheck.ts` were a ninth, partial list.

Adding a tool meant editing up to eight places, and nothing checked that they agreed. The defaults fail
safe: an unknown tool asks for approval and gets the full scope check. But a property like "its
arguments are hosts" stayed true only if someone remembered the right list.

There was already one drift. `SAME_TASK_FETCH_TOOL_IDS` held bare names (`http_request`), but since every
tool moved to the tool server it was compared with the full id (`tools.http_request`). So the same-task
fetch reuse never applied, and every repeated fetch went back to a human.

## Decision

Add `backend/src/services/toolProfiles.ts`. It holds one `ToolProfile` per tool name, and every
behaviour above is read from it:

- the derived sets (`toolNamesWhere(...)`);
- the profile itself (`toolProfile(name)`), for the install hint.

A tool with no profile gets `DEFAULT_TOOL_PROFILE`: it asks first, gets the full scope check, and its
runs are never reused or skipped.

Two tests guard it:

- every tool in the tool server's `DEFAULT_CATALOG` has a profile, and every profile names a catalog
  tool;
- each derived set equals the list it replaced, so the refactor changes no behaviour.

The one exception is the same-task fetch fix, which has its own test.

## Options considered

### A: a backend registry (chosen)

| Dimension | Assessment |
| --- | --- |
| Complexity | Low: one file, the same data in one place |
| Trust | 8Rack decides its own safety properties; the server only reports names |
| Drift | A test catches a catalog tool with no profile |

**Pros:** one place to add a tool, and the trust model stays as `DEVELOPMENT.md` describes it.
**Cons:** the catalog (Python) and the profiles (TypeScript) are still two files to edit for a new tool.

### B: the server sends the properties in each tool's MCP metadata

| Dimension | Assessment |
| --- | --- |
| Complexity | Medium: a schema in the `_meta` the server sends, and parsing it in `mcpClient.ts` |
| Trust | 8Rack would take a server's word for how strictly to check that server's own tools |
| Drift | None: one source |

**Pros:** a tool is added in one file.
**Cons:** a misconfigured or compromised server could mark its own tools workspace-only, skipping the
scope check, or approval-free. Rejected for that reason.

## Consequences

- **Easier:** adding a tool is a catalog entry plus one profile record. The guard test names whichever
  is missing. Reading what 8Rack does with a tool takes one record.
- **Harder:** nothing much. Every service that used a list imports `toolProfiles.ts` instead.
- **Revisit:** the orchestrator split (`TODO.md`, Architecture step 2) moves the loop guards that read
  `reusableRuns` and `sameTaskFetch`.

## Action items

1. [x] `toolProfiles.ts` with every catalog tool, and the guard tests.
2. [x] Derive the eight lists and the install hints from it.
3. [x] Fix the same-task fetch comparison (match on the name on the server).
4. [x] Split `orchestrator.ts` (Architecture step 2): the loop guards that read `reusableRuns` and
   `sameTaskFetch` are now in `services/orchestrator/loopGuards.ts`.
