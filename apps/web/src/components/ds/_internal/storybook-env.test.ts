/**
 * Plan §1 decision 7 and §4 step 0 (a)/(d), exercised for real in Node:
 * - loading .storybook/main.ts forces the no-secrets path even when the shell points at a real env file;
 * - next.config then loads nothing and skips assertEnv() under the Storybook dev phase;
 * - without the Storybook flag, `next dev` (development-server phase) still throws on a missing secret.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const WEB = path.resolve(here, "../../../..");
const CANARY_KEYS = ["SB_CANARY_SECRET", "NEXT_PUBLIC_SB_CANARY", "STORYBOOK_SB_CANARY"];
let canaryFile = "";
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  canaryFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sb-env-")), "canary.env");
  fs.writeFileSync(canaryFile, CANARY_KEYS.map((k) => `${k}=sb-canary-value-${k}`).join("\n"));
  vi.resetModules();
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("Storybook env guard (plan §1 decision 7)", () => {
  it("importing .storybook/main.ts overrides a shell CLIPCART_ENV_FILE with the missing .no-env file", async () => {
    process.env.CLIPCART_ENV_FILE = canaryFile;
    delete process.env.CLIPCART_STORYBOOK;
    await import("../../../../.storybook/main");
    expect(process.env.CLIPCART_STORYBOOK).toBe("1");
    expect(path.normalize(process.env.CLIPCART_ENV_FILE!)).toBe(path.join(WEB, ".storybook", ".no-env"));
  }, 60_000);

  it("then next.config (dev-server phase, as vite-plugin-storybook-nextjs loads it) reads no secrets and does not throw", async () => {
    process.env.CLIPCART_ENV_FILE = canaryFile;
    for (const k of CANARY_KEYS) delete process.env[k];
    await import("../../../../.storybook/main");
    const { default: config } = await import("../../../../next.config");
    expect(() => config("phase-development-server")).not.toThrow();
    expect(CANARY_KEYS.filter((k) => process.env[k] !== undefined)).toEqual([]);
  }, 60_000);

  it("the test phase (Vitest) is guarded too", async () => {
    process.env.CLIPCART_ENV_FILE = canaryFile;
    await import("../../../../.storybook/main");
    const { default: config } = await import("../../../../next.config");
    expect(() => config("phase-test")).not.toThrow();
    expect(CANARY_KEYS.filter((k) => process.env[k] !== undefined)).toEqual([]);
  }, 60_000);

  it("negative control: without the flag, `next dev` still throws when the env file is missing (step 0 (d))", async () => {
    delete process.env.CLIPCART_STORYBOOK;
    process.env.CLIPCART_ENV_FILE = path.join(path.dirname(canaryFile), "missing.env");
    for (const k of ["DATABASE_URL", "BETTER_AUTH_SECRET"]) delete process.env[k];
    const { default: config } = await import("../../../../next.config");
    expect(() => config("phase-development-server")).toThrow();
  }, 60_000);

  it("CLIPCART_STORYBOOK must be exactly '1' (e.g. 'true' does not skip assertEnv)", async () => {
    process.env.CLIPCART_STORYBOOK = "true";
    process.env.CLIPCART_ENV_FILE = path.join(path.dirname(canaryFile), "missing.env");
    for (const k of ["DATABASE_URL", "BETTER_AUTH_SECRET"]) delete process.env[k];
    const { default: config } = await import("../../../../next.config");
    expect(() => config("phase-development-server")).toThrow();
  }, 60_000);

  it("production build phase never runs assertEnv (unchanged behaviour)", async () => {
    delete process.env.CLIPCART_STORYBOOK;
    process.env.CLIPCART_ENV_FILE = path.join(path.dirname(canaryFile), "missing.env");
    const { default: config } = await import("../../../../next.config");
    expect(() => config("phase-production-build")).not.toThrow();
  }, 60_000);
});
