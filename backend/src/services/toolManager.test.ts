import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env.js";
import {
  abortAllExecutions,
  cancelExecution,
  confirmExecution,
  getExecution,
  getLiveOutput,
  listExecutions,
  loadExecutionsFromDisk,
  MAX_LIVE_OUTPUT_CHARS,
  rejectExecution,
  MAX_PENDING_STDIN_BYTES,
  requestExecution,
} from "./toolManager.js";
import { getMission, onMissionDeleted } from "./missionManager.js";
import { callMcpTool, getMcpTool, listMcpTools, offlineServerFor } from "./mcpClient.js";
import type { McpTool } from "./mcpClient.js";
import { listActivity } from "./activityLog.js";
import { subscribeMission } from "./missionEvents.js";
import { listMissionIds, readMissionJson, readMissionRecord, writeMissionJson, writeMissionRecord } from "./missionStore.js";
import {
  ExecToolDisabledError,
  ExecToolNotFoundError,
  McpServerOfflineError,
  ExecutionNotFoundError,
  InvalidToolArgumentsError,
  OutOfScopeError,
  PrivilegedCommandError,
  TooManyConcurrentExecutionsError,
} from "./errors.js";
import type { Mission } from "../types/mission.js";

vi.mock("./missionStore.js", () => ({
  listMissionIds: vi.fn(async () => []),
  readMissionJson: vi.fn(async () => []),
  writeMissionJson: vi.fn(async () => undefined),
  writeMissionRecord: vi.fn(async () => undefined),
  readMissionRecord: vi.fn(async () => undefined),
}));

vi.mock("./missionManager.js", () => ({ getMission: vi.fn(async () => undefined), onMissionDeleted: vi.fn() }));
const mockGetMission = vi.mocked(getMission);
const mockGetMcpTool = vi.mocked(getMcpTool);
const mockCallMcpTool = vi.mocked(callMcpTool);
const mockOnMissionDeleted = vi.mocked(onMissionDeleted);
/** Captured once, synchronously, right here at module load rather than read lazily inside
 * purgeMission - a future `beforeEach(() => vi.clearAllMocks())` (see orchestrator.test.ts, which
 * needed exactly this) would otherwise wipe mockOnMissionDeleted.mock.calls before any test body
 * runs, since these registrations only ever happen once, at import time. Every module in this
 * test's import graph that calls onMissionDeleted(...) at its own top level (toolManager.ts's own
 * handler, plus findingsManager.ts's transitively) registered here, in whatever order ESM
 * evaluated their imports. */
const registeredPurgeHandlers = mockOnMissionDeleted.mock.calls.map(([handler]) => handler);
/** Replicates exactly what the real (mocked-away) missionManager.ts#deleteMission does: call every
 * registered handler for the given id. */
function purgeMission(missionId: string) {
  for (const handler of registeredPurgeHandlers) handler(missionId);
}

vi.mock("./mcpClient.js", () => ({ getMcpTool: vi.fn(), listMcpTools: vi.fn(), callMcpTool: vi.fn(), offlineServerFor: vi.fn() }));

/** The tool server these tests run against. Its "test" tool answers like the Node scripts the old
 * local tests ran: `process.stdout.write('x')` prints x, `setTimeout(...)` runs until cancelled. */
const serverTool = (toolName: string, overrides: Partial<McpTool> = {}): McpTool => ({
  id: `tools.${toolName}`,
  serverId: "tools",
  toolName,
  description: "",
  enabled: true,
  requiresApproval: true,
  installed: true,
  ...overrides,
});
const serverTools = [
  serverTool("test"),
  serverTool("disabled", { enabled: false }),
  serverTool("write_file"),
  serverTool("read_file"),
  serverTool("nmap"),
];
const ok = (stdout: string) => ({ success: true, stdout, stderr: "", exitCode: 0, timedOut: false, truncated: false });

beforeEach(() => {
  mockGetMcpTool.mockImplementation((id) => serverTools.find((t) => t.id === id));
  vi.mocked(listMcpTools).mockReturnValue(serverTools);
  mockCallMcpTool.mockClear();
  mockCallMcpTool.mockImplementation(async (_server, _name, args, signal, content) => {
    if (args.some((a) => a.includes("setTimeout"))) {
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (content !== undefined) return ok(content);
    const printed = args.map((a) => /process\.stdout\.write\('([^']*)'\)/.exec(a)?.[1]).find((x) => x !== undefined);
    return ok(printed ?? "");
  });
});

describe("requestExecution validation", () => {
  it("rejects an unknown tool", async () => {
    await expect(requestExecution({ tool: "nope", arguments: [], missionId: "p" })).rejects.toThrow(
      ExecToolNotFoundError,
    );
  });

  it("refuses a tool that isn't on a tool server, naming the id it likely meant", async () => {
    const request = requestExecution({ tool: "nmap", arguments: ["127.0.0.2"], missionId: "p" });
    await expect(request).rejects.toThrow(ExecToolNotFoundError);
    await expect(request).rejects.toThrow(/tools\.nmap/);
  });

  it("says the tool server is offline rather than that the tool doesn't exist", async () => {
    vi.mocked(offlineServerFor).mockReturnValueOnce({
      id: "tools",
      url: "http://127.0.0.1:8767/mcp",
      knowledgeBase: false,
      state: "error",
      error: "Can't reach the server (ECONNREFUSED)",
      tools: [],
      skippedTools: 0,
      checkedAt: 1,
    });
    const request = requestExecution({ tool: "tools.offline_tool", arguments: [], missionId: "p" });
    await expect(request).rejects.toThrow(McpServerOfflineError);
    await expect(request).rejects.toThrow(/tool server "tools" is offline \(Can't reach the server \(ECONNREFUSED\)\)/);
  });

  it("rejects a disabled tool", async () => {
    await expect(requestExecution({ tool: "tools.disabled", arguments: [], missionId: "p" })).rejects.toThrow(
      ExecToolDisabledError,
    );
  });

  it("rejects malformed arguments", async () => {
    await expect(
      requestExecution({ tool: "tools.test", arguments: [123 as unknown as string], missionId: "p" }),
    ).rejects.toThrow(InvalidToolArgumentsError);
  });

  it("rejects a command that invokes sudo, since tools run non-interactively with no TTY", async () => {
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["-c", "sudo pacman -S katana"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
  });

  it("rejects a command that invokes su/doas/pkexec", async () => {
    await expect(requestExecution({ tool: "tools.test", arguments: ["su", "-c", "whoami"], missionId: "p" })).rejects.toThrow(
      PrivilegedCommandError,
    );
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["doas pacman -S katana"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
  });

  it("does not false-positive on words that merely contain 'su'", async () => {
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["supervisorctl status"],
      missionId: "p",
    });
    expect(record.status).toBe("pending_confirmation");
  });

  it("rejects case-variant spellings of the escalation verbs (Sudo/SUDO/PkExec)", async () => {
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["Sudo", "pacman", "-S", "katana"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["bash", "-c", "SUDO whoami"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["PkExec", "-h"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
  });

  it("rejects an env-wrapped escalation, but allows a plain env VAR=x command", async () => {
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["env", "PATH=/tmp/evil", "sudo", "whoami"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["env", "LANG=C", "nmap", "-h"],
      missionId: "p",
    });
    expect(record.status).toBe("pending_confirmation");
  });

  it("doesn't refuse a URL whose path happens to contain an escalation verb", async () => {
    for (const url of ["https://example.com/su/", "https://example.com/admin/sudo", "http://su.example.com/"]) {
      const record = await requestExecution({ tool: "tools.test", arguments: ["-s", url], missionId: "p" });
      expect(record.status).toBe("pending_confirmation");
    }
  });

  it("still rejects an escalation verb given by path or inside a subshell", async () => {
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["-c", "bin/sudo whoami"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["-c", "echo $(sudo id)"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["-c", "true&&su -"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
  });

  it("rejects setsid, since its child would escape process-group cancellation (A4)", async () => {
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["setsid", "sudo", "whoami"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["setsid", "nc", "-lvp", "4444"], missionId: "p" }),
    ).rejects.toThrow(PrivilegedCommandError);
  });
});

describe("resolvedCommand stdin visibility (write_file)", () => {
  it("appends a byte-count annotation when stdin is supplied, without leaking the content itself", async () => {
    const record = await requestExecution({
      tool: "tools.write_file",
      arguments: ["notes.txt"],
      missionId: "p",
      stdin: "hello world",
    });
    expect(record.resolvedCommand).toMatch(/\(stdin: 11 bytes\)$/);
    expect(record.resolvedCommand).not.toContain("hello world");
  });

  it("uses the real UTF-8 byte length, not the JS string length", async () => {
    const record = await requestExecution({
      tool: "tools.write_file",
      arguments: ["notes.txt"],
      missionId: "p",
      stdin: "héllo", // 5 JS chars, 6 UTF-8 bytes (é is 2 bytes)
    });
    expect(record.resolvedCommand).toMatch(/\(stdin: 6 bytes\)$/);
  });

  it("refuses a write_file with no content, which would empty the file", async () => {
    await expect(requestExecution({ tool: "tools.write_file", arguments: ["notes.txt"], missionId: "p" })).rejects.toThrow(
      /needs its content/,
    );
  });

  it("adds no annotation for a tool that takes no stdin", async () => {
    const record = await requestExecution({ tool: "tools.read_file", arguments: ["notes.txt"], missionId: "p", stdin: "x" });
    expect(record.resolvedCommand).not.toContain("stdin");
  });
});

describe("confirm / reject / cancel lifecycle", () => {
  it("parks a confirmation-required request as pending_confirmation without running it", async () => {
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["process.stdout.write('hi')"],
      missionId: "proj-park",
    });

    expect(record.status).toBe("pending_confirmation");
    expect(record.result).toBeUndefined();
    expect(record.cwd).toBe("scanning host (tools)");
  });

  it("carries an agent-driven request's agentId onto the resulting record, undefined for a manual one", async () => {
    const agentDriven = await requestExecution({
      tool: "tools.test",
      arguments: [],
      missionId: "proj-agent",
      agentId: "recon-agent",
    });
    expect(agentDriven.agentId).toBe("recon-agent");

    const manual = await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-agent" });
    expect(manual.agentId).toBeUndefined();
  });

  it("runs the tool on the server on confirmExecution and records its output", async () => {
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["process.stdout.write('confirmed-output')"],
      missionId: "proj-confirm",
    });

    const finished = await confirmExecution(record.id);

    expect(finished.status).toBe("completed");
    expect(finished.result?.stdout).toBe("confirmed-output");
    expect(finished.result?.success).toBe(true);
  });

  it("throws confirming an execution that isn't pending anymore", async () => {
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["process.stdout.write('x')"],
      missionId: "proj-double-confirm",
    });
    await confirmExecution(record.id);

    await expect(confirmExecution(record.id)).rejects.toThrow(InvalidToolArgumentsError);
  });

  it("throws confirming/rejecting/cancelling an unknown execution id", async () => {
    await expect(confirmExecution("nope")).rejects.toThrow(ExecutionNotFoundError);
    expect(() => rejectExecution("nope")).toThrow(ExecutionNotFoundError);
    expect(() => cancelExecution("nope")).toThrow(ExecutionNotFoundError);
  });

  it("rejects a pending execution and refuses a second reject", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-reject" });

    const rejected = rejectExecution(record.id);
    expect(rejected.status).toBe("rejected");
    expect(() => rejectExecution(record.id)).toThrow(InvalidToolArgumentsError);
  });

  it("refuses to cancel an execution that isn't currently running", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-cancel-idle" });
    expect(() => cancelExecution(record.id)).toThrow(InvalidToolArgumentsError);
  });

  it("cancels a running execution", async () => {
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["setTimeout(() => {}, 5000)"],
      missionId: "proj-cancel-running",
    });

    const runPromise = confirmExecution(record.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    cancelExecution(record.id);

    const finished = await runPromise;
    expect(finished.status).toBe("cancelled");
    expect(finished.result?.cancelled).toBe(true);
  });
});

describe("global execution concurrency cap", () => {
  it("rejects confirming beyond the cap without consuming the execution, then allows it once a slot frees", async () => {
    const records = await Promise.all(
      Array.from({ length: env.maxConcurrentExecutions }, () =>
        requestExecution({
          tool: "tools.test",
          arguments: ["setTimeout(() => {}, 5000)"],
          missionId: "proj-concurrency-cap",
        }),
      ),
    );
    const runPromises = records.map((r) => confirmExecution(r.id));
    await new Promise((resolve) => setTimeout(resolve, 100)); // let every slot actually spawn

    const overCap = await requestExecution({
      tool: "tools.test",
      arguments: ["process.stdout.write('finally-ran')"],
      missionId: "proj-concurrency-cap",
    });
    await expect(confirmExecution(overCap.id)).rejects.toThrow(TooManyConcurrentExecutionsError);
    // Rejected before spending anything - still parked exactly as before, retryable.
    expect(overCap.status).toBe("pending_confirmation");

    records.forEach((r) => cancelExecution(r.id));
    await Promise.all(runPromises);

    const finished = await confirmExecution(overCap.id);
    expect(finished.status).toBe("completed");
    expect(finished.result?.stdout).toBe("finally-ran");
  });
});

describe("mission deletion purges executions (ghost-record regression coverage)", () => {
  it("removes a deleted mission's executions from listExecutions", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-purge-a" });
    expect(listExecutions("proj-purge-a")).toContainEqual(expect.objectContaining({ id: record.id }));

    purgeMission("proj-purge-a");

    expect(listExecutions("proj-purge-a")).toEqual([]);
    expect(getExecution(record.id)).toBeUndefined();
  });

  it("does not touch another mission's executions", async () => {
    const untouched = await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-purge-untouched" });
    await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-purge-b" });

    purgeMission("proj-purge-b");

    expect(getExecution(untouched.id)).toBeDefined();
    expect(listExecutions("proj-purge-untouched")).toHaveLength(1);
  });

  it("aborts a still-running execution for the deleted mission instead of leaving it running", async () => {
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["setTimeout(() => {}, 5000)"],
      missionId: "proj-purge-running",
    });
    const runPromise = confirmExecution(record.id);
    await new Promise((resolve) => setTimeout(resolve, 100)); // let it actually spawn

    purgeMission("proj-purge-running");

    const finished = await runPromise;
    expect(finished.status).toBe("cancelled");
    expect(finished.result?.cancelled).toBe(true);
    // Purged from the Map entirely, not just left there marked cancelled.
    expect(getExecution(record.id)).toBeUndefined();
  });

  it("frees the concurrency slot a purged running execution held", async () => {
    const running = await requestExecution({
      tool: "tools.test",
      arguments: ["setTimeout(() => {}, 5000)"],
      missionId: "proj-purge-slot",
    });
    const runPromise = confirmExecution(running.id);
    await new Promise((resolve) => setTimeout(resolve, 100));

    purgeMission("proj-purge-slot");
    await runPromise;

    // With the purged execution's controller cleaned up, a fresh batch up to the cap must not
    // immediately hit TooManyConcurrentExecutionsError because of a leaked slot.
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["process.stdout.write('ok')"],
      missionId: "proj-purge-slot-2",
    });
    const finished = await confirmExecution(record.id);
    expect(finished.status).toBe("completed");
  });
});

describe("listExecutions", () => {
  it("only returns executions for the requested mission", async () => {
    await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-a" });
    await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-a" });
    await requestExecution({ tool: "tools.test", arguments: [], missionId: "proj-b" });

    expect(listExecutions("proj-a")).toHaveLength(2);
    expect(listExecutions("proj-b")).toHaveLength(1);
    expect(listExecutions("proj-a").every((r) => r.missionId === "proj-a")).toBe(true);
  });
});

describe("mission scope enforcement", () => {
  function fixtureMission(overrides: Partial<Mission> = {}): Mission {
    return { id: "proj-scope", name: "Scoped Mission", notes: "", createdAt: 0, ...overrides };
  }

  it("allows a request when the mission has no scope configured", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission());
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["evil.com"],
      missionId: "proj-scope",
    });
    expect(record.status).toBe("pending_confirmation");
    expect(record.scopeWarning).toBeUndefined();
  });

  it("allows a request whose extracted target is in scope", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["example.com"] }));
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["curl", "https://example.com"],
      missionId: "proj-scope",
    });
    expect(record.status).toBe("pending_confirmation");
    expect(record.scopeWarning).toBeUndefined();
  });

  it("blocks a request whose extracted target is outside scope", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["example.com"] }));
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["curl", "https://evil.com"], missionId: "proj-scope" }),
    ).rejects.toThrow(OutOfScopeError);

    const events = listActivity("proj-scope");
    expect(events.some((e) => e.type === "scope_blocked" && (e.meta?.offending as string[])?.includes("evil.com"))).toBe(true);
  });

  it("checks every host-shaped argument of a tool that runs without approval", async () => {
    const dig = serverTool("dig", { requiresApproval: false });
    mockGetMcpTool.mockImplementation((id) => (id === dig.id ? dig : serverTools.find((t) => t.id === id)));
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["example.com"] }));
    await expect(
      requestExecution({ tool: "tools.dig", arguments: ["@ns.evil.gg", "example.com"], missionId: "proj-scope" }),
    ).rejects.toThrow(OutOfScopeError);
  });

  it("checks every host-shaped argument of curl, even when it asks first", async () => {
    const curl = serverTool("curl");
    mockGetMcpTool.mockImplementation((id) => (id === curl.id ? curl : serverTools.find((t) => t.id === id)));
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["example.com"] }));
    await expect(
      requestExecution({ tool: "tools.curl", arguments: ["https://example.com", "localhost:3001/api"], missionId: "proj-scope" }),
    ).rejects.toThrow(OutOfScopeError);
  });

  it("blocks a request whose target is explicitly out of scope even without a scope allowlist", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission({ outOfScope: ["evil.com"] }));
    await expect(
      requestExecution({ tool: "tools.test", arguments: ["evil.com"], missionId: "proj-scope" }),
    ).rejects.toThrow(OutOfScopeError);
  });

  it("attaches a scopeWarning (but still parks it) when no target can be found and only outOfScope is configured", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission({ outOfScope: ["evil.com"] }));
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["process.stdout.write('x')"],
      missionId: "proj-scope",
    });
    expect(record.status).toBe("pending_confirmation");
    expect(record.scopeWarning).toMatch(/could not identify a target/i);
  });

  it("blocks a request when a strict scope allowlist is configured and no target can be found", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["example.com"] }));
    await expect(
      requestExecution({
        tool: "tools.test",
        arguments: ["process.stdout.write('x')"],
        missionId: "proj-scope",
      }),
    ).rejects.toThrow(OutOfScopeError);
  });

  it("does not fail the request when the mission lookup itself throws, but attaches a warning", async () => {
    mockGetMission.mockRejectedValueOnce(new Error("disk error"));
    const record = await requestExecution({ tool: "tools.test", arguments: ["evil.com"], missionId: "proj-scope" });
    expect(record.status).toBe("pending_confirmation");
    expect(record.scopeWarning).toMatch(/could not be checked/i);
  });

  it("attaches a warning instead of silently skipping the check when the mission doesn't exist", async () => {
    mockGetMission.mockResolvedValueOnce(undefined);
    const record = await requestExecution({ tool: "tools.test", arguments: ["evil.com"], missionId: "proj-scope" });
    expect(record.status).toBe("pending_confirmation");
    expect(record.scopeWarning).toMatch(/could not be checked/i);
  });

  it("re-checks scope at confirm time and blocks if it's now out of scope", async () => {
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["example.com"] }));
    const record = await requestExecution({
      tool: "tools.test",
      arguments: ["curl", "https://example.com"],
      missionId: "proj-scope",
    });
    expect(record.scopeWarning).toBeUndefined();

    // The mission's scope was tightened between request and confirm.
    mockGetMission.mockResolvedValueOnce(fixtureMission({ scope: ["other.com"] }));
    await expect(confirmExecution(record.id)).rejects.toThrow(OutOfScopeError);
  });
});

describe("confirmation races", () => {
  it("runs the tool once when confirm is sent twice", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: ["process.stdout.write('once')"], missionId: "proj-double" });

    const results = await Promise.allSettled([confirmExecution(record.id), confirmExecution(record.id)]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(getExecution(record.id)?.result?.stdout).toBe("once");
  });

  it("doesn't run a tool rejected while its confirm is still awaiting", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: ["process.stdout.write('ran')"], missionId: "proj-race" });

    const confirming = confirmExecution(record.id).catch(() => undefined);
    rejectExecution(record.id);
    await confirming;

    expect(getExecution(record.id)?.status).toBe("rejected");
    expect(getExecution(record.id)?.result).toBeUndefined();
  });
});

describe("stdin of requests nobody decides on", () => {
  it("fails the oldest pending write once waiting content passes the cap, instead of keeping it forever", async () => {
    const half = "x".repeat(MAX_PENDING_STDIN_BYTES / 2 + 1);
    const first = await requestExecution({ tool: "tools.write_file", arguments: ["a.txt"], missionId: "proj-stdin-mem", stdin: half });
    const second = await requestExecution({ tool: "tools.write_file", arguments: ["b.txt"], missionId: "proj-stdin-mem", stdin: half });

    expect(getExecution(first.id)?.status).toBe("failed");
    expect(getExecution(first.id)?.result?.stderr).toMatch(/waiting for approval/);
    expect(getExecution(second.id)?.status).toBe("pending_confirmation");
  });
});

describe("stdin across a concurrency-cap refusal", () => {
  it("still has its stdin when the refused confirm is retried", async () => {
    const blockers = await Promise.all(
      Array.from({ length: env.maxConcurrentExecutions }, () =>
        requestExecution({ tool: "tools.test", arguments: ["setTimeout(() => {}, 5000)"], missionId: "proj-stdin-cap" }),
      ),
    );
    const running = blockers.map((r) => confirmExecution(r.id));
    await new Promise((resolve) => setTimeout(resolve, 100));

    const record = await requestExecution({
      tool: "tools.write_file",
      arguments: ["notes.txt"],
      missionId: "proj-stdin-cap",
      stdin: "keep me",
    });
    await expect(confirmExecution(record.id)).rejects.toThrow(TooManyConcurrentExecutionsError);

    blockers.forEach((r) => cancelExecution(r.id));
    await Promise.all(running);

    const finished = await confirmExecution(record.id);
    expect(finished.result?.stdout).toBe("keep me");
  });
});

describe("privileged command matching", () => {
  it("doesn't mistake a hostname containing a privileged verb for that verb", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: ["curl", "https://su.example.com"], missionId: "proj-su" });
    expect(record.status).toBe("pending_confirmation");
  });

  it("still blocks the bare verb", async () => {
    await expect(requestExecution({ tool: "tools.test", arguments: ["su", "root"], missionId: "proj-su" })).rejects.toThrow(
      PrivilegedCommandError,
    );
  });
});

describe("abortAllExecutions", () => {
  it("stops every running tool", async () => {
    const record = await requestExecution({ tool: "tools.test", arguments: ["setTimeout(() => {}, 5000)"], missionId: "proj-abort-all" });
    const running = confirmExecution(record.id);
    await new Promise((resolve) => setTimeout(resolve, 100));

    abortAllExecutions();

    expect((await running).status).toBe("cancelled");
  });
});

describe("loadExecutionsFromDisk recovery", () => {
  function onDisk(id: string, status: string, resolvedCommand = "tool") {
    return { id, missionId: "proj-hydrate", toolId: "test-tool", status, resolvedCommand, arguments: [], createdAt: 0 };
  }

  it("fails what can't survive a restart and leaves the rest alone", async () => {
    vi.mocked(listMissionIds).mockResolvedValueOnce(["proj-hydrate"]);
    vi.mocked(readMissionJson).mockResolvedValueOnce([
      onDisk("hyd-running", "running"),
      onDisk("hyd-stdin", "pending_confirmation", "tee x (stdin: 11 bytes)"),
      onDisk("hyd-pending", "pending_confirmation"),
    ]);

    await loadExecutionsFromDisk();

    expect(getExecution("hyd-running")?.status).toBe("failed");
    expect(getExecution("hyd-stdin")?.status).toBe("failed");
    expect(getExecution("hyd-pending")?.status).toBe("pending_confirmation");
  });
});

describe("execution output on disk", () => {
  const result = { stdout: "", stderr: "", exitCode: 0, executionTimeMs: 1, success: true, timedOut: false, cancelled: false, truncated: false };

  it("merges a run's stored output back into its record on load", async () => {
    vi.mocked(listMissionIds).mockResolvedValueOnce(["proj-output"]);
    vi.mocked(readMissionJson).mockResolvedValueOnce([
      { id: "out-1", missionId: "proj-output", toolId: "t", status: "completed", resolvedCommand: "t", arguments: [], createdAt: 0, result, outputStored: true },
    ]);
    vi.mocked(readMissionRecord).mockResolvedValueOnce({ stdout: "open 443/tcp", stderr: "" });

    await loadExecutionsFromDisk();

    expect(readMissionRecord).toHaveBeenCalledWith("proj-output", "execution-output", "out-1");
    expect(getExecution("out-1")?.result?.stdout).toBe("open 443/tcp");
  });

  it("says so when the stored output is gone", async () => {
    vi.mocked(listMissionIds).mockResolvedValueOnce(["proj-output"]);
    vi.mocked(readMissionJson).mockResolvedValueOnce([
      { id: "out-2", missionId: "proj-output", toolId: "t", status: "completed", resolvedCommand: "t", arguments: [], createdAt: 0, result, outputStored: true },
    ]);
    vi.mocked(readMissionRecord).mockResolvedValueOnce(undefined);

    await loadExecutionsFromDisk();

    expect(getExecution("out-2")?.result?.stderr).toMatch(/missing/);
  });

  it("writes a settled run's output once, to its own file, and keeps it out of executions.json", async () => {
    vi.mocked(listMissionIds).mockResolvedValueOnce(["proj-output-2"]);
    vi.mocked(readMissionJson).mockResolvedValueOnce([
      // An old-format record: output inline. The next persist moves it out.
      { id: "out-3", missionId: "proj-output-2", toolId: "t", status: "pending_confirmation", resolvedCommand: "t", arguments: [], createdAt: 0 },
      { id: "out-4", missionId: "proj-output-2", toolId: "t", status: "completed", resolvedCommand: "t", arguments: [], createdAt: 1, result: { ...result, stdout: "big output" } },
    ]);
    await loadExecutionsFromDisk();
    vi.mocked(writeMissionJson).mockClear();
    vi.mocked(writeMissionRecord).mockClear();

    rejectExecution("out-3"); // any change persists the mission's executions

    await vi.waitFor(() => expect(writeMissionJson).toHaveBeenCalled());
    expect(writeMissionRecord).toHaveBeenCalledWith("proj-output-2", "execution-output", "out-4", expect.objectContaining({ stdout: "big output" }));
    const index = vi.mocked(writeMissionJson).mock.calls.at(-1)![2] as { id: string; outputStored?: boolean; result?: { stdout: string } }[];
    const stored = index.find((r) => r.id === "out-4")!;
    expect(stored.outputStored).toBe(true);
    expect(stored.result?.stdout).toBe("");
    // In memory the record keeps its output.
    expect(getExecution("out-4")?.result?.stdout).toBe("big output");
  });
});

describe("MCP tool executions", () => {
  const mcpTool = (overrides: Partial<McpTool> = {}): McpTool => ({
    id: "tools.nmap",
    serverId: "tools",
    toolName: "nmap",
    description: "Network scanner on the scanning host.",
    enabled: true,
    requiresApproval: true,
    ...overrides,
  });

  const callOk = { success: true, stdout: "22/tcp open ssh", stderr: "", exitCode: 0, timedOut: false, truncated: false };

  it("parks an enabled MCP tool as pending confirmation with an mcp marker - nothing runs yet", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0 });

    const record = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" });

    expect(record.status).toBe("pending_confirmation");
    expect(record.mcp).toEqual({ serverId: "tools", toolName: "nmap" });
    expect(record.toolId).toBe("tools.nmap");
    expect(record.resolvedCommand).toBe("[mcp:tools] nmap 127.0.0.2");
    expect(mockCallMcpTool).not.toHaveBeenCalled();
  });

  it("records the address the scanning host says its scans leave from", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool({ sourceAddress: "203.0.113.7" }));
    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0 });

    const record = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" });

    expect(record.sourceAddress).toBe("203.0.113.7");
  });

  it("refuses a disabled MCP tool", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool({ enabled: false }));
    await expect(
      requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" }),
    ).rejects.toThrow(ExecToolDisabledError);
  });

  it("runs the tool on the server at confirm time and records the raw result", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValue({ id: "proj-mcp", name: "M", notes: "", createdAt: 0 });
    mockCallMcpTool.mockResolvedValue(callOk);

    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" });
    const startedAs: string[] = [];
    const onStarted = vi.fn((r: { status: string }) => startedAs.push(r.status));
    const done = await confirmExecution(pending.id, onStarted);

    expect(mockCallMcpTool).toHaveBeenCalledWith("tools", "nmap", ["127.0.0.2"], expect.any(AbortSignal), undefined, expect.any(Function));
    // The confirm route answers on onStarted - an MCP run must fire it too, or the request hangs.
    expect(onStarted).toHaveBeenCalledOnce();
    expect(startedAs).toEqual(["running"]);
    expect(done.status).toBe("completed");
    expect(done.result?.stdout).toBe("22/tcp open ssh");
    expect(done.result?.success).toBe(true);
  });

  it("keeps and publishes a run's output while it runs, and drops it once the run settles", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValue({ id: "proj-live", name: "M", notes: "", createdAt: 0 });
    const events: unknown[] = [];
    const unsubscribe = subscribeMission("proj-live", (e) => events.push(e));
    let midRun: string | undefined;
    mockCallMcpTool.mockImplementation(async (_s, _t, _a, _signal, _content, onOutput) => {
      onOutput?.("Starting Nmap\n");
      onOutput?.("22/tcp open\n");
      midRun = getLiveOutput(pending.id);
      return callOk;
    });

    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-live" });
    await confirmExecution(pending.id);
    unsubscribe();

    expect(midRun).toBe("Starting Nmap\n22/tcp open\n");
    expect(events.filter((e) => (e as { type: string }).type === "tool_output")).toEqual([
      { type: "tool_output", executionId: pending.id, content: "Starting Nmap\n" },
      { type: "tool_output", executionId: pending.id, content: "22/tcp open\n" },
    ]);
    expect(getLiveOutput(pending.id)).toBeUndefined();
  });

  it("keeps only the end of a long run's live output", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValue({ id: "proj-live", name: "M", notes: "", createdAt: 0 });
    let midRun = "";
    mockCallMcpTool.mockImplementation(async (_s, _t, _a, _signal, _content, onOutput) => {
      onOutput?.("a".repeat(MAX_LIVE_OUTPUT_CHARS));
      onOutput?.("THE END");
      midRun = getLiveOutput(pending.id) ?? "";
      return callOk;
    });

    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-live" });
    await confirmExecution(pending.id);

    expect(midRun.length).toBe(MAX_LIVE_OUTPUT_CHARS);
    expect(midRun.endsWith("THE END")).toBe(true);
  });

  it("refuses to run without asking when the confirm-time scope check only warns", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0 });
    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" });
    mockGetMission.mockResolvedValueOnce(undefined); // the mission can't be loaded at confirm time

    await expect(confirmExecution(pending.id, undefined, { refuseScopeWarning: true })).rejects.toThrow(/scope/i);

    expect(mockCallMcpTool).not.toHaveBeenCalled();
    expect(getExecution(pending.id)?.status).toBe("pending_confirmation");
  });

  it("runs tools.write_file with its content and never stores it", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool({ id: "tools.write_file", toolName: "write_file" }));
    mockGetMission.mockResolvedValue({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["example.com"] });
    mockCallMcpTool.mockResolvedValue({ ...callOk, stdout: "" });

    const pending = await requestExecution({ tool: "tools.write_file", arguments: ["notes/a.txt"], stdin: "secret notes", missionId: "proj-mcp" });

    expect(pending.resolvedCommand).toBe("[mcp:tools] write_file notes/a.txt (stdin: 12 bytes)");
    expect(JSON.stringify(pending)).not.toContain("secret notes");
    const done = await confirmExecution(pending.id);
    expect(mockCallMcpTool).toHaveBeenCalledWith("tools", "write_file", ["notes/a.txt"], expect.any(AbortSignal), "secret notes", expect.any(Function));
    expect(done.status).toBe("completed");
    expect(JSON.stringify(done)).not.toContain("secret notes");
  });

  it("passes no content to a tool that takes none", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValue({ id: "proj-mcp", name: "M", notes: "", createdAt: 0 });
    mockCallMcpTool.mockResolvedValue(callOk);

    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], stdin: "ignored", missionId: "proj-mcp" });
    await confirmExecution(pending.id);

    expect(pending.resolvedCommand).toBe("[mcp:tools] nmap 127.0.0.2");
    expect(mockCallMcpTool).toHaveBeenCalledWith("tools", "nmap", ["127.0.0.2"], expect.any(AbortSignal), undefined, expect.any(Function));
  });

  it("tools.read_file needs no target under a strict scope", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool({ id: "tools.read_file", toolName: "read_file" }));
    mockGetMission.mockResolvedValue({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["example.com"] });

    const pending = await requestExecution({ tool: "tools.read_file", arguments: ["notes.example.org.txt"], missionId: "proj-mcp" });

    expect(pending.status).toBe("pending_confirmation");
    expect(pending.scopeWarning).toBeUndefined();
  });

  it("refuses a file URL for http_request", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool({ id: "tools.http_request", toolName: "http_request" }));
    mockGetMission.mockResolvedValue({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["example.com"] });

    await expect(
      requestExecution({ tool: "tools.http_request", arguments: ["file:///etc/passwd"], missionId: "proj-mcp" }),
    ).rejects.toThrow(OutOfScopeError);
  });

  it("settles as failed when the server call throws", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValue({ id: "proj-mcp", name: "M", notes: "", createdAt: 0 });
    mockCallMcpTool.mockRejectedValue(new Error("Can't reach the scanning host (ECONNREFUSED)"));

    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" });
    const done = await confirmExecution(pending.id);

    expect(done.status).toBe("failed");
    expect(done.result?.stderr).toContain("ECONNREFUSED");
  });

  it("enforces mission scope on an MCP tool - an out-of-scope target blocks the request", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["example.com"] });

    await expect(
      requestExecution({ tool: "tools.nmap", arguments: ["https://evil.com"], missionId: "proj-mcp" }),
    ).rejects.toThrow(OutOfScopeError);
    expect(mockCallMcpTool).not.toHaveBeenCalled();
  });

  it("blocks an MCP tool with no identifiable target under a strict scope allowlist (never local-only)", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["example.com"] });

    await expect(
      requestExecution({ tool: "tools.nmap", arguments: ["--version"], missionId: "proj-mcp" }),
    ).rejects.toThrow(OutOfScopeError);
  });

  it("re-checks scope at confirm time - a now-out-of-scope target throws instead of calling the server", async () => {
    mockGetMcpTool.mockReturnValue(mcpTool());
    // In scope at request time, then the mission's scope changes before confirm.
    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["127.0.0.2"] });
    const pending = await requestExecution({ tool: "tools.nmap", arguments: ["127.0.0.2"], missionId: "proj-mcp" });

    mockGetMission.mockResolvedValueOnce({ id: "proj-mcp", name: "M", notes: "", createdAt: 0, scope: ["example.com"] });
    await expect(confirmExecution(pending.id)).rejects.toThrow(OutOfScopeError);
    expect(mockCallMcpTool).not.toHaveBeenCalled();
  });
});
