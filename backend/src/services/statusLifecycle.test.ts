import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_LIFECYCLE,
  SCAN_LIFECYCLE,
  TASK_LIFECYCLE,
  WORK_ORDER_LIFECYCLE,
  isFinal,
  moveTo,
  recoverInterrupted,
  type Lifecycle,
} from "./statusLifecycle.js";

type S = "running" | "waiting" | "done" | "failed";
const LC: Lifecycle<S> = { name: "thing", live: ["running"], final: ["done", "failed"], reopen: { done: ["running"] } };

afterEach(() => vi.restoreAllMocks());

describe("moveTo", () => {
  it("moves between unfinished statuses", () => {
    const r = { status: "running" as S };
    expect(moveTo(LC, r, "waiting")).toBe(true);
    expect(r.status).toBe("waiting");
  });

  it("moves into a final status", () => {
    const r = { status: "running" as S };
    expect(moveTo(LC, r, "failed")).toBe(true);
    expect(r.status).toBe("failed");
  });

  it("keeps the first final status: a late settle doesn't overwrite it", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = { status: "failed" as S };
    expect(moveTo(LC, r, "done")).toBe(false);
    expect(r.status).toBe("failed");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("thing: failed -> done refused"));
  });

  it("allows only the listed ways out of a final status", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const done = { status: "done" as S };
    expect(moveTo(LC, done, "running")).toBe(true);
    const failed = { status: "failed" as S };
    expect(moveTo(LC, failed, "running")).toBe(false);
  });

  it("treats a move to the same status as done", () => {
    const r = { status: "done" as S };
    expect(moveTo(LC, r, "done")).toBe(true);
  });
});

describe("recoverInterrupted", () => {
  it("settles a record whose status needs a process that died with the old server", () => {
    const r = { status: "running" as S, error: "" };
    recoverInterrupted(LC, r, (x) => {
      x.status = "failed";
      x.error = "restarted";
    });
    expect(r).toEqual({ status: "failed", error: "restarted" });
  });

  it("leaves every other record alone", () => {
    const settle = vi.fn();
    for (const status of ["waiting", "done", "failed"] as S[]) recoverInterrupted(LC, { status }, settle);
    expect(settle).not.toHaveBeenCalled();
  });
});

describe("the app's lifecycles", () => {
  it("say which statuses are final", () => {
    expect(isFinal(EXECUTION_LIFECYCLE, "rejected")).toBe(true);
    expect(isFinal(EXECUTION_LIFECYCLE, "pending_confirmation")).toBe(false);
    expect(isFinal(TASK_LIFECYCLE, "max_time_reached")).toBe(true);
    expect(isFinal(TASK_LIFECYCLE, "waiting_guidance")).toBe(false);
    expect(isFinal(WORK_ORDER_LIFECYCLE, "cancelled")).toBe(true);
    expect(isFinal(WORK_ORDER_LIFECYCLE, "waiting_approval")).toBe(false);
    expect(isFinal(SCAN_LIFECYCLE, "completed")).toBe(true);
  });

  it("let a human continue a completed task, and nothing else reopen", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(moveTo(TASK_LIFECYCLE, { status: "completed" as const }, "running")).toBe(true);
    expect(moveTo(TASK_LIFECYCLE, { status: "cancelled" as const }, "running")).toBe(false);
    expect(moveTo(WORK_ORDER_LIFECYCLE, { status: "cancelled" as const }, "completed")).toBe(false);
    expect(moveTo(EXECUTION_LIFECYCLE, { status: "rejected" as const }, "running")).toBe(false);
  });
});
