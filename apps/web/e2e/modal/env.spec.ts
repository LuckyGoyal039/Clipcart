/**
 * parseServerEnv on fixtures (no server needed): local mode must boot whatever the MODAL_* lines say;
 * modal mode (the default) must refuse a malformed wake URL or a short token, and a Vercel production
 * deploy must have both.
 */
import { expect, test } from "@playwright/test";
import { parseServerEnv } from "../../src/server/env";

const BASE: Record<string, string> = {
  DATABASE_URL: "postgresql://localhost/clipcart_fixture",
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3000",
  S3_ENDPOINT: "http://127.0.0.1:9000",
  S3_REGION: "auto",
  S3_ACCESS_KEY_ID: "fixture",
  S3_SECRET_ACCESS_KEY: "fixture",
  S3_BUCKET: "fixture",
};
const TOKEN = "t".repeat(40);

function parse(extra: Record<string, string | undefined>) {
  return parseServerEnv({ ...BASE, ...extra });
}

test("modal (the default) with empty MODAL_* lines (as in .env.example) boots off Vercel production", () => {
  const r = parse({ MODAL_WAKE_URL: "", MODAL_WAKE_TOKEN: "" });
  expect(r.ok).toBe(true);
  if (r.ok) {
    expect(r.env.WORKER_MODE).toBe("modal");
    expect(r.env.MODAL_WAKE_URL).toBeUndefined();
    expect(r.env.MODAL_WAKE_TOKEN).toBeUndefined();
  }
});

test("with the MODAL_* keys absent it boots in modal mode (wakes are skipped, the Modal sweep starts jobs)", () => {
  const r = parse({});
  expect(r.ok && r.env.WORKER_MODE).toBe("modal");
});

test("local mode with a malformed wake URL and a short token still boots", () => {
  const r = parse({ WORKER_MODE: "local", MODAL_WAKE_URL: "::not a url::", MODAL_WAKE_TOKEN: "short" });
  expect(r.ok).toBe(true);
});

test("an empty WORKER_MODE means modal", () => {
  const r = parse({ WORKER_MODE: "" });
  expect(r.ok && r.env.WORKER_MODE).toBe("modal");
});

test("an unknown WORKER_MODE is rejected", () => {
  const r = parse({ WORKER_MODE: "cloud" });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.names).toEqual(["WORKER_MODE"]);
});

test("a Vercel production deploy in modal mode without URL, token and proxy pair names all four keys", () => {
  for (const extra of [{}, { MODAL_WAKE_URL: "", MODAL_WAKE_TOKEN: "" }]) {
    const r = parse({ WORKER_MODE: "modal", VERCEL_ENV: "production", ...extra });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.names.sort()).toEqual(["MODAL_PROXY_TOKEN_ID", "MODAL_PROXY_TOKEN_SECRET", "MODAL_WAKE_TOKEN", "MODAL_WAKE_URL"]);
    }
  }
});

test("a Vercel production deploy needs the Modal proxy token pair (the prod wake endpoint has proxy auth)", () => {
  const base = { WORKER_MODE: "modal", VERCEL_ENV: "production", MODAL_WAKE_URL: "https://ws--clipcart-wake.modal.run", MODAL_WAKE_TOKEN: TOKEN };
  const r = parse(base);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.names.sort()).toEqual(["MODAL_PROXY_TOKEN_ID", "MODAL_PROXY_TOKEN_SECRET"]);
  expect(parse({ ...base, MODAL_PROXY_TOKEN_ID: "wk-abc", MODAL_PROXY_TOKEN_SECRET: "ws-def" }).ok).toBe(true);
  // a preview deploy or a laptop dev server does not need the pair
  expect(parse({ ...base, VERCEL_ENV: "preview" }).ok).toBe(true);
});

test("VIDEO_RESERVE_USD is optional (the engine decides its default) and must be non-negative", () => {
  const r = parse({});
  expect(r.ok && r.env.VIDEO_RESERVE_USD).toBeUndefined();
  expect(parse({ VIDEO_RESERVE_USD: "-0.1" }).ok).toBe(false);
  const r2 = parse({ VIDEO_RESERVE_USD: "0.25", CLIPCART_VIDEO_ENGINE: "ltx_modal" });
  expect(r2.ok && r2.env.VIDEO_RESERVE_USD).toBe(0.25);
});

test("modal mode with a short token is rejected", () => {
  const r = parse({ WORKER_MODE: "modal", MODAL_WAKE_URL: "https://ws--clipcart-wake.modal.run", MODAL_WAKE_TOKEN: "t".repeat(31) });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.names).toEqual(["MODAL_WAKE_TOKEN"]);
});

test("modal mode with a non-loopback http URL or a malformed URL is rejected", () => {
  for (const url of ["http://ws--clipcart-wake.modal.run", "ftp://127.0.0.1/wake", "not a url", "http://10.0.0.5/wake"]) {
    const r = parse({ WORKER_MODE: "modal", MODAL_WAKE_URL: url, MODAL_WAKE_TOKEN: TOKEN });
    expect(r.ok, url).toBe(false);
    if (!r.ok) expect(r.names).toEqual(["MODAL_WAKE_URL"]);
  }
});

test("modal mode with an https URL, or http on loopback, and a 32+ char token is ok", () => {
  for (const url of ["https://ws--clipcart-wake.modal.run", "http://127.0.0.1:3199/wake", "http://localhost:3199/wake"]) {
    const r = parse({ WORKER_MODE: "modal", MODAL_WAKE_URL: url, MODAL_WAKE_TOKEN: TOKEN });
    expect(r.ok, url).toBe(true);
    if (r.ok) expect(r.env.WORKER_MODE).toBe("modal");
  }
});

test("errors name keys, never values", () => {
  const r = parse({ WORKER_MODE: "modal", MODAL_WAKE_URL: "http://secret-host-marker/wake", MODAL_WAKE_TOKEN: "secret-token-marker" });
  expect(r.ok).toBe(false);
  expect(JSON.stringify(r)).not.toContain("secret-");
});

test("a wake URL without a token is refused even off production", () => {
  const r = parse({ MODAL_WAKE_URL: "https://ws--clipcart-wake.modal.run" });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.names).toEqual(["MODAL_WAKE_TOKEN"]);
});

test("Modal proxy token values come as a pair", () => {
  const one = parse({ MODAL_PROXY_TOKEN_ID: "wk-abc" });
  expect(one.ok).toBe(false);
  if (!one.ok) expect(one.names).toEqual(["MODAL_PROXY_TOKEN_SECRET"]);
  expect(parse({ MODAL_PROXY_TOKEN_ID: "wk-abc", MODAL_PROXY_TOKEN_SECRET: "ws-def" }).ok).toBe(true);
});

test("MONTHLY_BUDGET_USD defaults to 10 and must be a non-negative number", () => {
  const r = parse({});
  expect(r.ok && r.env.MONTHLY_BUDGET_USD).toBe(10);
  expect(parse({ MONTHLY_BUDGET_USD: "-1" }).ok).toBe(false);
  const r16 = parse({ MONTHLY_BUDGET_USD: "16" });
  expect(r16.ok && r16.env.MONTHLY_BUDGET_USD).toBe(16);
});
