import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { env } from "../config/env.js";
import { createApp } from "../app.js";
import { setApiToken } from "../services/apiToken.js";

/** The access token every harness request carries unless a test overrides the header. */
export const TEST_API_TOKEN = "test-api-token-0123456789abcdefghijklmnop";

export interface TestResponse {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- tests read arbitrary JSON
  headers: Record<string, string | string[] | undefined>;
  /** The body's bytes, for a binary response. */
  raw: Buffer;
}

export interface TestServer {
  request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<TestResponse>;
  /** The first `count` non-empty lines of a streamed (NDJSON) GET, parsed, then hangs up. */
  readLines(path: string, count: number): Promise<unknown[]>;
  close(): Promise<void>;
}

/**
 * The real app (every guard and mount path) on a random port. Requests carry the Host, Origin and access
 * token a browser on the real frontend would send, so hostCheck/originCheck pass the way they do in use -
 * node:http rather than fetch, which won't set Host.
 */
export async function startTestServer(): Promise<TestServer> {
  setApiToken(TEST_API_TOKEN);
  const server: Server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    request(method, path, body, headers = {}) {
      // A Buffer is sent as it is (an upload; set its Content-Type in headers), anything else as JSON.
      const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body);
      const contentType = Buffer.isBuffer(body) ? "application/octet-stream" : "application/json";
      return new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method,
            path,
            headers: {
              Host: `localhost:${env.port}`,
              Origin: env.corsOrigin,
              "X-8Rack-Token": TEST_API_TOKEN,
              ...(payload ? { "Content-Type": contentType, "Content-Length": Buffer.byteLength(payload) } : {}),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              const raw = Buffer.concat(chunks);
              const text = raw.toString("utf-8");
              let parsed: unknown = text;
              try {
                parsed = text ? JSON.parse(text) : undefined;
              } catch {
                // Not JSON - leave the text.
              }
              resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers, raw });
            });
          },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
      });
    },
    readLines(path, count) {
      return new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "GET",
            path,
            headers: { Host: `localhost:${env.port}`, Origin: env.corsOrigin, "X-8Rack-Token": TEST_API_TOKEN },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf-8");
            res.on("data", (chunk: string) => {
              text += chunk;
              const lines = text.split("\n").filter((l) => l.trim());
              if (lines.length >= count && text.endsWith("\n")) {
                req.destroy();
                resolve(lines.slice(0, count).map((l) => JSON.parse(l)));
              }
            });
          },
        );
        req.on("error", (err) => {
          if (!req.destroyed) reject(err);
        });
        req.end();
      });
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A finished NDJSON response (a POST stream such as a report or scan run), one parsed object per line. */
export function ndjsonLines(res: TestResponse): unknown[] {
  return res.raw
    .toString("utf-8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}
