import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { errorHandler } from "./errorHandler.js";

function run(err: unknown) {
  const res = { status: vi.fn(() => res), json: vi.fn(() => res), headersSent: false };
  errorHandler(err as Error, {} as Request, res as unknown as Response, vi.fn());
  return res;
}

describe("errorHandler body-parser failures", () => {
  it("honors a body-parser 400 for malformed JSON", () => {
    const res = run(Object.assign(new SyntaxError("Unexpected token"), { status: 400, expose: true }));
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("honors a body-parser 413 for an oversized body", () => {
    const res = run(Object.assign(new Error("request entity too large"), { status: 413, expose: true }));
    expect(res.status).toHaveBeenCalledWith(413);
  });

  it("keeps an unknown error at an opaque 500", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = run(new Error("secret internals"));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "Internal server error", code: "INTERNAL_ERROR" });
    spy.mockRestore();
  });
});

describe("errorHandler MCP failures", () => {
  it("maps an offline tool server to a 503", async () => {
    const { McpServerOfflineError } = await import("../services/errors.js");
    const res = run(new McpServerOfflineError("tools", "tools.nmap", "Can't reach the server"));
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "MCP_SERVER_OFFLINE" }));
  });

  it("maps an MCP request failure to a 502 with its message", async () => {
    const { McpRequestError } = await import("../services/errors.js");
    const res = run(new McpRequestError('MCP server "rag": No answer within 10000 ms'));
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({ error: 'MCP server "rag": No answer within 10000 ms', code: "MCP_REQUEST_FAILED" });
  });
});
