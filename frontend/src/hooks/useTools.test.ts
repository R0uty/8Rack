import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useTools } from "./useTools";
import { fetchExecutions } from "../services/toolsApi";
import type { ExecutionRecord } from "../types/execution";

vi.mock("../services/toolsApi", () => ({ fetchExecutions: vi.fn() }));

const mockFetchExecutions = vi.mocked(fetchExecutions);

const fixtureExecution: ExecutionRecord = {
  id: "exec-1",
  toolId: "nmap",
  arguments: [],
  resolvedCommand: "nmap",
  cwd: "/",
  status: "completed",
  createdAt: 0,
};

describe("useTools", () => {
  it("skips execution history when missionId is null", async () => {
    const { result } = renderHook(() => useTools(null));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.executions).toEqual([]);
    expect(mockFetchExecutions).not.toHaveBeenCalled();
  });

  it("loads execution history scoped to a missionId", async () => {
    mockFetchExecutions.mockResolvedValue([fixtureExecution]);
    const { result } = renderHook(() => useTools("proj-1"));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(mockFetchExecutions).toHaveBeenCalledWith("proj-1");
    expect(result.current.executions).toEqual([fixtureExecution]);
  });

  it("re-fetches when missionId changes", async () => {
    mockFetchExecutions.mockResolvedValue([]);
    const { result, rerender } = renderHook(({ missionId }) => useTools(missionId), {
      initialProps: { missionId: "proj-1" as string | null },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockFetchExecutions).toHaveBeenCalledWith("proj-1");

    rerender({ missionId: "proj-2" });
    await waitFor(() => expect(mockFetchExecutions).toHaveBeenLastCalledWith("proj-2"));
  });

  it("ignores a stale previous-mission response that resolves after a mission switch", async () => {
    let resolveOld!: (executions: ExecutionRecord[]) => void;
    mockFetchExecutions.mockImplementation((id: string) =>
      id === "proj-1" ? new Promise<ExecutionRecord[]>((r) => { resolveOld = r; }) : Promise.resolve([]),
    );

    const { result, rerender } = renderHook(({ missionId }) => useTools(missionId), {
      initialProps: { missionId: "proj-1" as string | null },
    });
    await waitFor(() => expect(mockFetchExecutions).toHaveBeenCalledWith("proj-1"));

    rerender({ missionId: "proj-2" });
    await waitFor(() => expect(mockFetchExecutions).toHaveBeenLastCalledWith("proj-2"));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      resolveOld([{ ...fixtureExecution, id: "stale-exec" }]);
    });

    expect(result.current.executions).toEqual([]);
  });

  it("surfaces a load failure", async () => {
    mockFetchExecutions.mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useTools("proj-1"));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("boom");
  });
});
