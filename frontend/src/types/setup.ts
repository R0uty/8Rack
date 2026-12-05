/** Mirrors backend/src/services/setupCheck.ts. */
export type SetupItemState = "ok" | "missing" | "warning";

export interface SetupItem {
  id: string;
  label: string;
  state: SetupItemState;
  detail?: string;
  fix?: string;
}

export interface SetupStatus {
  ollama: SetupItem;
  models: SetupItem[];
  /** Each tool server, every enabled tool it lacks, and every tool the scan profiles or the Factory
   * Director need that no online server runs. */
  toolServers: SetupItem[];
  ready: boolean;
}
