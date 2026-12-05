import { useCallback, useEffect, useRef, useState } from "react";
import { useRefreshOnChange } from "./useMissionEvents";
import { fetchExecutions } from "../services/toolsApi";
import type { ExecutionRecord } from "../types/execution";

/** A mission's tool execution history; pass null when no mission is selected yet. The tools themselves
 * are on the tool servers - see useMcpServers. */
export function useTools(missionId: string | null) {
  const [executions, setExecutions] = useState<ExecutionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /** Tracks the mission the view currently means to show, so a slow in-flight response for a
   * previous mission can't land in the new one's state (views stay mounted across a mission
   * switch). Updated before `refresh`'s effect fires, so a stale resolution is always caught. */
  const missionIdRef = useRef(missionId);
  useEffect(() => {
    missionIdRef.current = missionId;
  }, [missionId]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const executionList = missionId ? await fetchExecutions(missionId) : [];
      if (missionIdRef.current !== missionId) return;
      setExecutions(executionList);
    } catch (err) {
      if (missionIdRef.current !== missionId) return;
      setError(err instanceof Error ? err.message : "Failed to load the execution history");
    } finally {
      if (missionIdRef.current === missionId) setLoading(false);
    }
  }, [missionId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRefreshOnChange(missionId, ["executions"], refresh);

  return { executions, loading, error, refresh };
}
