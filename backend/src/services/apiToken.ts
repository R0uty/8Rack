import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The access token every /api request has to carry (middleware/requireApiToken.ts). 8Rack has no
 * accounts, and listening on 127.0.0.1 doesn't keep out other programs on this machine - the Kali tool
 * server among them - so the browser proves it was given the link ./start.sh prints, the way Jupyter's
 * token link works. The token lives in backend/data/api-token (gitignored, mode 600) and survives
 * restarts, so a browser that saved it once keeps working.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const API_TOKEN_FILE = path.resolve(__dirname, "../../data/api-token");
const MIN_LENGTH = 32;

let current: string | undefined;

export async function loadOrCreateApiToken(file: string = API_TOKEN_FILE): Promise<string> {
  let token: string | undefined;
  try {
    token = (await readFile(file, "utf-8")).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (!token || token.length < MIN_LENGTH) {
    token = randomBytes(32).toString("base64url");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${token}\n`, { mode: 0o600 });
  }
  // writeFile's mode only applies when it creates the file - an existing one keeps whatever it had.
  await chmod(file, 0o600);
  current = token;
  return token;
}

/** For tests, and for the startup path above. */
export function setApiToken(token: string | undefined): void {
  current = token;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time comparison (digests make the lengths equal). False when no token is loaded. */
export function apiTokenMatches(supplied: string | undefined): boolean {
  if (!current || typeof supplied !== "string" || !supplied) return false;
  return timingSafeEqual(digest(supplied), digest(current));
}
