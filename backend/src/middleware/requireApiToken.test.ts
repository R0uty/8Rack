import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { setApiToken } from "../services/apiToken.js";
import { API_TOKEN_HEADER, requireApiToken } from "./requireApiToken.js";

const TOKEN = "t".repeat(43);

function run(method: string, token?: string) {
  const res = { status: vi.fn(() => res), json: vi.fn(() => res) };
  const next = vi.fn();
  const headers: Record<string, string> = token === undefined ? {} : { [API_TOKEN_HEADER]: token };
  requireApiToken({ method, headers } as unknown as Request, res as unknown as Response, next);
  return { res, next };
}

afterEach(() => setApiToken(undefined));

describe("requireApiToken", () => {
  it("lets a request with the token through", () => {
    setApiToken(TOKEN);
    expect(run("GET", TOKEN).next).toHaveBeenCalled();
  });

  it.each([["GET"], ["POST"]])("refuses a %s without the token, reads included", (method) => {
    setApiToken(TOKEN);
    const { res, next } = run(method);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "API_TOKEN_REQUIRED" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses a wrong token", () => {
    setApiToken(TOKEN);
    expect(run("POST", "x".repeat(43)).res.status).toHaveBeenCalledWith(401);
  });

  it("refuses everything when no token is loaded", () => {
    expect(run("GET", "").res.status).toHaveBeenCalledWith(401);
  });

  it("leaves CORS preflights alone", () => {
    setApiToken(TOKEN);
    expect(run("OPTIONS").next).toHaveBeenCalled();
  });
});
