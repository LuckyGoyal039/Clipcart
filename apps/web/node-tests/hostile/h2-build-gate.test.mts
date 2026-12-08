/**
 * The both-or-neither Google gate at BUILD time and at BOOT time, through the real next.config.ts called in a
 * child process per case (adopted from the track G hostile round). A real `next build` with only one key is a
 * manual check in the runbook; it is too slow for this suite.
 *
 * References:
 *  - FINAL-PLAN §3 next.config.ts: "if (phase === PHASE_PRODUCTION_BUILD) { const bad = parseGoogleEnv(process.env);
 *    if (bad.length) throw new Error(`Google sign-in env is half set or malformed: ${bad.join(", ")}`) }".
 *  - FINAL-PLAN §4 R3 "Half-set env: Build fails (names only); dev boot and env() refuse".
 *  - FINAL-PLAN §5d "build passes with Google unset, and fails when only the id is set (it must name GOOGLE_CLIENT_SECRET)".
 *  - FINAL-PLAN §0 "next build needs no secrets".
 *  - FINAL-PLAN §3 env.ts: values trimmed; id must match /^[0-9A-Za-z-]+\.apps\.googleusercontent\.com$/; secret min 10, no spaces.
 *  - docs/runbooks (FINAL-PLAN §7.11) "Build fails with 'half set': set the missing value, or remove both."
 *
 * Run (from apps/web): pnpm test:google:hostile
 * Only FAKE Google values are used. Never reads the real env file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "../..");
const TSX_CLI = fileURLToPath(import.meta.resolve("tsx/cli"));
const PROBE = path.join(HERE, "h2-config-probe.mts");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h2-gate-"));
const NO_FILE = path.join(TMP, "does-not-exist.env");

const PHASE_BUILD = "phase-production-build";
const PHASE_SERVER = "phase-production-server";
const PHASE_DEV = "phase-development-server";

// Fake values only. Distinct markers so a leak is easy to spot.
const ID = "000000000000-h2fakemarkerid.apps.googleusercontent.com";
const SECRET = "fake-h2-fake-secret-marker";

// Same fixture style as node-tests/google-env.test.mts (no real secrets).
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

/** process.env without anything the app reads, so the child sees only what a test sets. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(GOOGLE_|DATABASE_URL|BETTER_AUTH|S3_|WORKER_MODE|MODAL_|CLIPCART_|DAILY_|NEXT_)/i.test(k)) continue;
    out[k] = v;
  }
  return { ...out, CLIPCART_ENV_FILE: NO_FILE, NEXT_TELEMETRY_DISABLED: "1", ...extra } as unknown as NodeJS.ProcessEnv;
}

type Probe = { ok: true; distDir: string | null } | { ok: false; message: string };
function probe(phase: string, extra: Record<string, string>): Probe {
  const r = spawnSync(process.execPath, [TSX_CLI, PROBE, phase], { cwd: WEB, env: cleanEnv(extra), encoding: "utf8", timeout: 60_000 });
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  try {
    return JSON.parse(line) as Probe;
  } catch {
    throw new Error(`probe output not JSON (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
  }
}

function writeEnvFile(name: string, lines: string[]) {
  const f = path.join(TMP, name);
  fs.writeFileSync(f, lines.join("\n") + "\n");
  return f;
}

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------- next.config at build time

describe("next.config.ts in the build phase (parseGoogleEnv gate)", () => {
  test("B1 neither key -> config returned (build needs no secrets at all)", () => {
    const r = probe(PHASE_BUILD, {});
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("B2 both empty strings (like .env.example) -> passes", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("B3 both whitespace-only -> passes (blank means not set)", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: "   ", GOOGLE_CLIENT_SECRET: "\t " });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("B4 only the id -> throws 'half set' naming GOOGLE_CLIENT_SECRET, without the id value", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: ID });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.message, /Google sign-in env is half set or malformed: GOOGLE_CLIENT_SECRET\b/);
    assert.ok(!r.message.includes(ID), "message must not echo the id value");
    assert.ok(!r.message.includes("h2fakemarker"), "no fragment of the id value");
  });

  test("B5 only the secret -> throws naming GOOGLE_CLIENT_ID, without the secret value", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_SECRET: SECRET });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.message, /half set or malformed: GOOGLE_CLIENT_ID\b/);
    assert.ok(!r.message.includes(SECRET));
    assert.ok(!r.message.includes("h2-fake-secret"));
  });

  test("B6 id + blank secret -> names GOOGLE_CLIENT_SECRET", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "    " });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /: GOOGLE_CLIENT_SECRET\b/);
  });

  test("B7 malformed id + good secret -> names GOOGLE_CLIENT_ID only, no secret in message", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: "my-client-id", GOOGLE_CLIENT_SECRET: SECRET });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.message, /: GOOGLE_CLIENT_ID\. /);
    assert.ok(!r.message.includes(SECRET));
  });

  test("B8 short secret (< 10) with a good id -> names GOOGLE_CLIENT_SECRET", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: "short" });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /: GOOGLE_CLIENT_SECRET\b/);
  });

  test("B9 a valid fake pair with surrounding spaces -> passes (values are trimmed)", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_ID: `  ${ID} `, GOOGLE_CLIENT_SECRET: ` ${SECRET}\t` });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("B10 only the id, coming from the env FILE (laptop .env.local) -> build gate still fails", () => {
    const f = writeEnvFile("only-id.env", [`GOOGLE_CLIENT_ID=${ID}`, "GOOGLE_CLIENT_SECRET="]);
    const r = probe(PHASE_BUILD, { CLIPCART_ENV_FILE: f });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /: GOOGLE_CLIENT_SECRET\b/);
  });

  test("B11 the error tells the operator what to do (set both or neither)", () => {
    const r = probe(PHASE_BUILD, { GOOGLE_CLIENT_SECRET: SECRET });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither/);
  });
});

// ------------------------------------------------------------------------------------------- next.config at boot time

describe("next.config.ts at boot (assertEnv -> env())", () => {
  test("S1 next start with neither key and a full base env -> boots", () => {
    const r = probe(PHASE_SERVER, { ...BASE });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("S2 next start with only the id -> refuses, naming GOOGLE_CLIENT_SECRET, no value", () => {
    const r = probe(PHASE_SERVER, { ...BASE, GOOGLE_CLIENT_ID: ID });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.message, /ClipCart env is invalid or missing: GOOGLE_CLIENT_SECRET\b/);
    assert.ok(!r.message.includes(ID));
  });

  test("S3 next dev with only the secret -> refuses, naming GOOGLE_CLIENT_ID, no value", () => {
    const r = probe(PHASE_DEV, { ...BASE, GOOGLE_CLIENT_SECRET: SECRET });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.message, /invalid or missing: GOOGLE_CLIENT_ID\b/);
    assert.ok(!r.message.includes(SECRET));
  });

  test("S4 next start with a valid fake pair -> boots", () => {
    const r = probe(PHASE_SERVER, { ...BASE, GOOGLE_CLIENT_ID: ID, GOOGLE_CLIENT_SECRET: SECRET });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("S5 env file with blank GOOGLE_* lines (copied from .env.example) -> boots", () => {
    const f = writeEnvFile("blank.env", [...Object.entries(BASE).map(([k, v]) => `${k}=${v}`), "GOOGLE_CLIENT_ID=", "GOOGLE_CLIENT_SECRET="]);
    const r = probe(PHASE_SERVER, { CLIPCART_ENV_FILE: f });
    assert.equal(r.ok, true, JSON.stringify(r));
  });
});
