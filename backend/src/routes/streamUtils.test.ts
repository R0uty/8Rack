import { describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import { RequestCancelledError } from "../services/errors.js";
import { startNdjson, streamNdjson } from "./streamUtils.js";

/** Just enough of an Express response: headers, written lines, and headersSent after the first write. */
function fakeResponse() {
  const headers: Record<string, string> = {};
  const lines: string[] = [];
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader: (name: string, value: string) => (headers[name.toLowerCase()] = value),
    write: (text: string) => {
      res.headersSent = true;
      lines.push(text);
      return true;
    },
    end: vi.fn(() => {
      res.headersSent = true;
      res.writableEnded = true;
    }),
  };
  return { res: res as unknown as Response, raw: res, headers, lines };
}

describe("startNdjson", () => {
  it("sets the NDJSON headers and writes one JSON object per line", () => {
    const { res, headers, lines } = fakeResponse();
    const write = startNdjson(res);
    write({ type: "chunk", content: "a" });
    expect(headers["content-type"]).toBe("application/x-ndjson");
    expect(headers["cache-control"]).toBe("no-cache");
    expect(headers["x-accel-buffering"]).toBe("no");
    expect(lines).toEqual(['{"type":"chunk","content":"a"}\n']);
  });
});

describe("streamNdjson", () => {
  it("writes what the producer writes, then ends", async () => {
    const { res, raw, lines } = fakeResponse();
    const next = vi.fn();
    await streamNdjson(res, next, async (write) => {
      write({ n: 1 });
      write({ n: 2 });
    });
    expect(lines).toEqual(['{"n":1}\n', '{"n":2}\n']);
    expect(raw.end).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  it("hands an error to next() when nothing was written yet, so it gets a real status", async () => {
    const { res, raw } = fakeResponse();
    const next = vi.fn();
    const err = new Error("no such profile");
    await streamNdjson(res, next, async () => {
      throw err;
    });
    expect(next).toHaveBeenCalledWith(err);
    expect(raw.end).not.toHaveBeenCalled();
  });

  it("writes a terminal error line once the stream has started", async () => {
    const { res, raw, lines } = fakeResponse();
    const next = vi.fn();
    await streamNdjson(res, next, async (write) => {
      write({ type: "chunk" });
      throw new Error("model died");
    });
    expect(lines.at(-1)).toBe('{"type":"error","error":"model died"}\n');
    expect(raw.end).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  it("uses the caller's error line shape", async () => {
    const { res, lines } = fakeResponse();
    await streamNdjson(
      res,
      vi.fn(),
      async (write) => {
        write({});
        throw new Error("x");
      },
      (error) => ({ error }),
    );
    expect(lines.at(-1)).toBe('{"error":"x"}\n');
  });

  it("just ends on a cancelled request, with no error line", async () => {
    const { res, raw, lines } = fakeResponse();
    const next = vi.fn();
    await streamNdjson(res, next, async (write) => {
      write({});
      throw new RequestCancelledError();
    });
    expect(lines).toEqual(["{}\n"]);
    expect(raw.end).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });
});
