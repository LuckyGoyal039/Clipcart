import { describe, expect, it } from "vitest";
import { parseServerEnv } from "./env";
import { parseModalEnv } from "./modal-env";

// Fake values for the test only (not real tokens).
const WAKE = {
  MODAL_WAKE_URL: "https://example--clipcart-wake.modal.run",
  MODAL_WAKE_TOKEN: "t".repeat(48),
};
const PROXY = { MODAL_PROXY_TOKEN_ID: "wk-test-id", MODAL_PROXY_TOKEN_SECRET: "ws-test-secret" };
const ALL_FOUR = ["MODAL_WAKE_URL", "MODAL_WAKE_TOKEN", "MODAL_PROXY_TOKEN_ID", "MODAL_PROXY_TOKEN_SECRET"];

describe("parseModalEnv", () => {
  it("production with nothing set lists all four missing names (WORKER_MODE defaults to modal)", () => {
    expect(parseModalEnv({ VERCEL_ENV: "production" }).sort()).toEqual([...ALL_FOUR].sort());
    expect(parseModalEnv({ VERCEL_ENV: "production", WORKER_MODE: "" }).sort()).toEqual([...ALL_FOUR].sort());
    expect(parseModalEnv({ VERCEL_ENV: "production", WORKER_MODE: "modal" }).sort()).toEqual([...ALL_FOUR].sort());
  });

  it("production lists only what is missing", () => {
    expect(parseModalEnv({ VERCEL_ENV: "production", ...WAKE })).toEqual(["MODAL_PROXY_TOKEN_ID", "MODAL_PROXY_TOKEN_SECRET"]);
    expect(parseModalEnv({ VERCEL_ENV: "production", ...PROXY, MODAL_WAKE_URL: WAKE.MODAL_WAKE_URL })).toEqual(["MODAL_WAKE_TOKEN"]);
    expect(parseModalEnv({ VERCEL_ENV: "production", ...PROXY, MODAL_WAKE_TOKEN: WAKE.MODAL_WAKE_TOKEN })).toEqual(["MODAL_WAKE_URL"]);
  });

  it("production with everything set is fine", () => {
    expect(parseModalEnv({ VERCEL_ENV: "production", ...WAKE, ...PROXY })).toEqual([]);
  });

  it("returns names only, never values", () => {
    const out = parseModalEnv({ VERCEL_ENV: "production", MODAL_WAKE_URL: "not a url", MODAL_WAKE_TOKEN: "short-secret-value" });
    expect(out.join(" ")).not.toMatch(/not a url|short-secret-value/);
    expect(out).toEqual(expect.arrayContaining(["MODAL_WAKE_URL", "MODAL_WAKE_TOKEN"]));
  });

  it.each([{}, { VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }, { VERCEL_ENV: "" }])(
    "does not fail a non-production build with nothing set: %j",
    (raw) => expect(parseModalEnv(raw)).toEqual([]),
  );

  it("WORKER_MODE=local is fine, even in production", () => {
    expect(parseModalEnv({ VERCEL_ENV: "production", WORKER_MODE: "local" })).toEqual([]);
  });

  it("a half-set proxy pair is an error everywhere", () => {
    expect(parseModalEnv({ MODAL_PROXY_TOKEN_ID: "wk-test-id" })).toEqual(["MODAL_PROXY_TOKEN_SECRET"]);
    expect(parseModalEnv({ VERCEL_ENV: "preview", MODAL_PROXY_TOKEN_SECRET: "ws-test-secret" })).toEqual(["MODAL_PROXY_TOKEN_ID"]);
    expect(parseModalEnv({ VERCEL_ENV: "production", WORKER_MODE: "local", MODAL_PROXY_TOKEN_ID: "  ", MODAL_PROXY_TOKEN_SECRET: "ws-test-secret" })).toEqual(["MODAL_PROXY_TOKEN_ID"]);
    expect(parseModalEnv({ VERCEL_ENV: "production", ...WAKE, MODAL_PROXY_TOKEN_ID: "wk-test-id" })).toEqual(["MODAL_PROXY_TOKEN_SECRET"]);
  });

  it("the runtime check (parseServerEnv) reports the same Modal names", () => {
    const base = {
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "http://localhost:3000",
      S3_ENDPOINT: "http://localhost:9000",
      S3_REGION: "auto",
      S3_ACCESS_KEY_ID: "test",
      S3_SECRET_ACCESS_KEY: "test",
      S3_BUCKET: "test",
    };
    const runtime = parseServerEnv({ ...base, VERCEL_ENV: "production" });
    expect(runtime.ok).toBe(false);
    if (!runtime.ok) expect(runtime.names.sort()).toEqual([...ALL_FOUR].sort());
    expect(parseServerEnv({ ...base, VERCEL_ENV: "production", ...WAKE, ...PROXY }).ok).toBe(true);
    expect(parseServerEnv({ ...base, VERCEL_ENV: "preview" }).ok).toBe(true);
  });
});
