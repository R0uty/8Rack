import type { Response } from "express";
import { RequestCancelledError } from "../services/errors.js";
import type { ChatResponseChunk } from "../types/ollama.js";

/** Wires up an AbortController that fires when the client disconnects mid-stream. */
export function abortOnClientDisconnect(res: Response): AbortController {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller;
}

export type NdjsonWrite = (line: unknown) => void;

/**
 * Sets the NDJSON headers and returns the writer: one JSON object per line. Every streamed route uses
 * it (chat, report generation, scan runs, the mission event stream). X-Accel-Buffering keeps a proxy
 * from holding lines back.
 */
export function startNdjson(res: Response): NdjsonWrite {
  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  return (line) => {
    res.write(`${JSON.stringify(line)}\n`);
  };
}

/** The terminal line a stream ends with when it fails after it has started. */
const defaultErrorLine = (error: string) => ({ type: "error", error });

/**
 * Runs `produce` as a finite NDJSON stream and ends it. How a failure ends it, in one place:
 * - a cancelled request (the client left) just ends;
 * - an error before anything was written goes to `next`, so the client gets a real status and JSON body;
 * - an error after that is written as a last line (`errorLine`, `{type:"error", error}` by default),
 *   since the status is already sent.
 */
export async function streamNdjson(
  res: Response,
  next: (err: unknown) => void,
  produce: (write: NdjsonWrite) => Promise<void>,
  errorLine: (message: string) => unknown = defaultErrorLine,
): Promise<void> {
  const write = startNdjson(res);
  try {
    await produce(write);
    res.end();
  } catch (err) {
    if (err instanceof RequestCancelledError) {
      res.end();
      return;
    }
    if (!res.headersSent) {
      next(err);
      return;
    }
    write(errorLine(err instanceof Error ? err.message : "Unknown error"));
    res.end();
  }
}

/**
 * Writes an async generator of chat chunks to `res` as NDJSON, matching Ollama's own streaming format
 * (POST /api/chat, POST /api/agents/:id/chat). A late error is `{error}`, the shape chatApi.ts reads.
 */
export function pipeNdjsonStream(
  res: Response,
  stream: AsyncGenerator<ChatResponseChunk>,
  next: (err: unknown) => void,
): Promise<void> {
  return streamNdjson(
    res,
    next,
    async (write) => {
      for await (const chunk of stream) write(chunk);
    },
    (error) => ({ error }),
  );
}
