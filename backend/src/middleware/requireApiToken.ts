import type { NextFunction, Request, Response } from "express";
import { apiTokenMatches } from "../services/apiToken.js";

export const API_TOKEN_HEADER = "x-8rack-token";

/**
 * Every /api request - reads too, since missions, scopes and tool output are the sensitive part -
 * must carry the access token (services/apiToken.ts). hostCheck and originCheck stop web pages; this
 * stops other programs on this machine, which can send any Host or Origin they like. Preflights pass:
 * a browser sends them without custom headers, and cors() answers them.
 */
export function requireApiToken(req: Request, res: Response, next: NextFunction) {
  if (req.method === "OPTIONS") {
    next();
    return;
  }
  const supplied = req.headers[API_TOKEN_HEADER];
  if (apiTokenMatches(Array.isArray(supplied) ? supplied[0] : supplied)) {
    next();
    return;
  }
  res.status(401).json({
    error:
      "Missing or wrong access token. Open 8Rack through the link ./start.sh prints (it carries the token), " +
      `or send the "X-8Rack-Token" header with the contents of backend/data/api-token.`,
    code: "API_TOKEN_REQUIRED",
  });
}
