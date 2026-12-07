/**
 * Loads the ClipCart env file into process.env (without overriding values already set).
 *
 * The file is `process.env.CLIPCART_ENV_FILE`, or `<repo root>/.env.local` where the repo root
 * is the nearest folder above the current directory that holds `pnpm-workspace.yaml`
 * (two levels above apps/web). Used by next.config, drizzle.config, Playwright and scripts.
 * No dependencies on purpose: Node's built-in `util.parseEnv` does the parsing.
 */
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

let loadedFrom: string | null | undefined;

export function findRepoRoot(start = process.cwd()): string {
  let dir = path.resolve(/*turbopackIgnore: true*/ start);
  for (;;) {
    if (fs.existsSync(/*turbopackIgnore: true*/ path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start, "../..");
    dir = parent;
  }
}

export function envFilePath(): string {
  return process.env.CLIPCART_ENV_FILE || path.join(findRepoRoot(), ".env.local");
}

/** Returns the file it loaded, or null when the file does not exist (env may come from the host). */
export function loadEnvFile(): string | null {
  if (loadedFrom !== undefined) return loadedFrom;
  const file = envFilePath();
  if (!fs.existsSync(/*turbopackIgnore: true*/ file)) {
    loadedFrom = null;
    return null;
  }
  const values = parseEnv(fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  loadedFrom = file;
  return file;
}
