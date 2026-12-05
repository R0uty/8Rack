import { Router } from "express";
import { listServers, refreshServers, setMcpToolApproval, setMcpToolEnabled } from "../services/mcpClient.js";

export const mcpRouter = Router();

mcpRouter.get("/servers", (_req, res) => {
  res.json({ servers: listServers() });
});

/** Blocking - connects to every configured server and lists its tools, bounded per request by
 * MCP_REQUEST_TIMEOUT_MS. */
mcpRouter.post("/servers/refresh", async (_req, res, next) => {
  try {
    res.json({ servers: await refreshServers() });
  } catch (err) {
    next(err);
  }
});

/** The enable and approval switches. A discovered MCP tool starts disabled and no agent sees it until a
 * human turns it on here; `requiresApproval: false` lets agents run it without asking (scope is still
 * checked). Both persisted. `:id` is the "<server>.<tool>" catalog id. Body: `{"enabled"?: boolean,
 * "requiresApproval"?: boolean}`, at least one. Returns the updated server list. */
mcpRouter.patch("/tools/:id", async (req, res, next) => {
  const { enabled, requiresApproval } = (req.body ?? {}) as { enabled?: unknown; requiresApproval?: unknown };
  const valid = (v: unknown) => v === undefined || typeof v === "boolean";
  if ((enabled === undefined && requiresApproval === undefined) || !valid(enabled) || !valid(requiresApproval)) {
    res.status(400).json({ error: 'Request must be {"enabled"?: boolean, "requiresApproval"?: boolean}', code: "INVALID_REQUEST" });
    return;
  }
  try {
    if (typeof enabled === "boolean") await setMcpToolEnabled(req.params.id, enabled);
    if (typeof requiresApproval === "boolean") await setMcpToolApproval(req.params.id, requiresApproval);
    res.json({ servers: listServers() });
  } catch (err) {
    next(err);
  }
});
