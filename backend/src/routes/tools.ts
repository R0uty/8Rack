import { Router } from "express";
import {
  cancelExecution,
  confirmExecution,
  getExecution,
  listExecutions,
  rejectExecution,
  requestExecution,
} from "../services/toolManager.js";
import type { ToolRequestBody } from "../types/execution.js";
import { resumeAfterExecution } from "../services/missionRunner.js";

export const toolsRouter = Router();

interface ToolRequestBodyRaw {
  tool?: unknown;
  arguments?: unknown;
  missionId?: unknown;
  stdin?: unknown;
  agentId?: unknown;
}

function isValidToolRequest(body: ToolRequestBodyRaw): body is ToolRequestBody {
  return (
    typeof body.tool === "string" &&
    body.tool.trim().length > 0 &&
    Array.isArray(body.arguments) &&
    body.arguments.every((a) => typeof a === "string") &&
    typeof body.missionId === "string" &&
    body.missionId.trim().length > 0 &&
    (body.stdin === undefined || typeof body.stdin === "string") &&
    (body.agentId === undefined || typeof body.agentId === "string")
  );
}

toolsRouter.get("/executions", (req, res) => {
  const { missionId } = req.query;
  if (typeof missionId !== "string" || !missionId.trim()) {
    res.status(400).json({ error: "missionId query parameter is required", code: "INVALID_REQUEST" });
    return;
  }
  // ?status=pending_confirmation,running lets the dashboard's Approval Queue fetch only what it shows,
  // rather than up to 200 records carrying their full output.
  const { status } = req.query;
  const wanted = typeof status === "string" && status ? new Set(status.split(",").map((s) => s.trim())) : undefined;
  const executions = listExecutions(missionId);
  res.json({ executions: wanted ? executions.filter((e) => wanted.has(e.status)) : executions });
});

toolsRouter.get("/executions/:id", (req, res) => {
  const record = getExecution(req.params.id);
  if (!record) {
    res.status(404).json({ error: `Execution "${req.params.id}" was not found`, code: "EXECUTION_NOT_FOUND" });
    return;
  }
  res.json({ execution: record });
});

/** The standardized Tool Request format: {"tool": "tools.nmap", "arguments": ["-sV", ...]}. The tools
 * themselves are listed and switched in /api/mcp (routes/mcp.ts). */
toolsRouter.post("/request", async (req, res, next) => {
  const body = req.body as ToolRequestBodyRaw;
  if (!isValidToolRequest(body)) {
    res.status(400).json({
      error: 'Request must be {"tool": string, "arguments": string[], "missionId": string, "stdin"?: string}',
      code: "INVALID_REQUEST",
    });
    return;
  }
  try {
    const record = await requestExecution(body);
    res.status(201).json({ execution: record });
  } catch (err) {
    next(err);
  }
});

/**
 * Runs a pending execution. Answers as soon as the tool-server call is under way ({execution}) and lets
 * it finish in the background: the run belongs to the server, not to this request, so closing the tab
 * doesn't kill an approved scan. Cancelling is the explicit /cancel route. When the run settles, a work
 * order waiting on it is resumed (missionRunner.ts#resumeAfterExecution).
 */
toolsRouter.post("/executions/:id/confirm", (req, res, next) => {
  const { id } = req.params;
  let answered = false;
  confirmExecution(id, (record) => {
    answered = true;
    res.json({ execution: record });
  }).then(
    (record) => resumeAfterExecution(record.id),
    (err: unknown) => {
      if (!answered) next(err);
      else console.error(`[tools] execution "${id}" failed after it started:`, err);
    },
  );
});

toolsRouter.post("/executions/:id/reject", (req, res, next) => {
  try {
    const execution = rejectExecution(req.params.id);
    resumeAfterExecution(execution.id);
    res.json({ execution });
  } catch (err) {
    next(err);
  }
});

toolsRouter.post("/executions/:id/cancel", (req, res, next) => {
  try {
    res.json({ execution: cancelExecution(req.params.id) });
  } catch (err) {
    next(err);
  }
});
