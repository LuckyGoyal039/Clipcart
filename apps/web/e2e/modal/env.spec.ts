/**
 * parseServerEnv on fixtures (no server needed): local mode must boot whatever the MODAL_* lines say;
 * modal mode must refuse to boot without a usable wake URL and a long enough token.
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

test("local mode with empty MODAL_* lines (as in .env.example) boots", () => {
  const r = parse({ MODAL_WAKE_URL: "", MODAL_WAKE_TOKEN: "" });
  expect(r.ok).toBe(true);
  if (r.ok) {
    expect(r.env.WORKER_MODE).toBe("local");
    expect(r.env.MODAL_WAKE_URL).toBeUndefined();
    expect(r.env.MODAL_WAKE_TOKEN).toBeUndefined();
  }
});

test("local mode with the MODAL_* keys absent boots", () => {
  const r = parse({});
  expect(r.ok && r.env.WORKER_MODE).toBe("local");
});

test("local mode with a malformed wake URL and a short token still boots", () => {
  const r = parse({ WORKER_MODE: "local", MODAL_WAKE_URL: "::not a url::", MODAL_WAKE_TOKEN: "short" });
  expect(r.ok).toBe(true);
});

test("an empty WORKER_MODE means local", () => {
  const r = parse({ WORKER_MODE: "" });
  expect(r.ok && r.env.WORKER_MODE).toBe("local");
});

test("an unknown WORKER_MODE is rejected", () => {
  const r = parse({ WORKER_MODE: "cloud" });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.names).toEqual(["WORKER_MODE"]);
});

test("modal mode without URL and token names both keys", () => {
  for (const extra of [{}, { MODAL_WAKE_URL: "", MODAL_WAKE_TOKEN: "" }]) {
    const r = parse({ WORKER_MODE: "modal", ...extra });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.names.sort()).toEqual(["MODAL_WAKE_TOKEN", "MODAL_WAKE_URL"]);
  }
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
