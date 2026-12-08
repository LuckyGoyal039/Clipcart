/**
 * Hostile tester 1 (privacy + data gate): seeds its own eval_runs rows named `e2e-lbh1-<ts>-<kind>`
 * and deletes them again BY EXACT ID (never by prefix of anybody else's rows).
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { loadEnvFile } from "../../../src/server/load-env";
import fixture from "../../../src/lib/leaderboard/fixture-run.json";

export const PREFIX = "e2e-lbh1-";
const STATE_FILE = path.join(__dirname, "test-results", "h1-seed.json");

export type Fixture = typeof fixture;
export const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = any;

export function db() {
  loadEnvFile();
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL missing (set CLIPCART_ENV_FILE)");
  return postgres(process.env.DATABASE_URL, { prepare: false, max: 1, onnotice: () => {} });
}

/** Strings that must never appear in any public response or page (each is planted only where the gate must drop it). */
export const FORBIDDEN = [
  "S101",
  "S90",
  "X-Amz",
  "amazonaws",
  "s3://",
  "javascript:alert",
  "data:image",
  "evil.example",
  "/../",
  "subjects-private",
  "LBH1-UNKNOWN",
  "LBH1-DBNOTES",
  "LBH1-DBCONFIG",
  "LBH1-DBCOL",
  "LBH1-UNPUB",
  "LBH1-SMOKE",
  "LBH1-DIRTY",
  "LBH1-RUNNING",
  "LBH1-LOCALVAR",
  "LBH1-NOVARIANT",
  "LBH1-MODEMISMATCH",
  "LBH1-HTMLMETHOD",
];

/** XSS payloads planted in strings the gate legitimately passes through (they must be escaped). */
export const XSS = {
  gpuType: "<script>window.__lbh1xss=1</script>",
  costBasis: '<img src=x onerror="window.__lbh1xss=2">',
  subjectSet: '"><svg onload="window.__lbh1xss=3">',
  promptSetVersion: "</script><script>window.__lbh1xss=4</script>",
  headline: '<iframe srcdoc="<script>window.__lbh1xss=5</script>"></iframe>',
  sampleCategory: "<img src=x onerror=window.__lbh1xss=6>",
  samplePrompt: "<script>window.__lbh1xss=7</script>",
  byCategory: "<svg/onload=window.__lbh1xss=8>",
  flag: "<b onmouseover=window.__lbh1xss=9>LBH1FLAG</b>",
};
/** Raw (unescaped) HTML fragments that must never appear in the served HTML. */
export const RAW_XSS = ["<script>window.__lbh1xss", "<img src=x onerror", "<svg onload", "<svg/onload", "<iframe srcdoc", "<b onmouseover"];

/** Distinctive interval: if it shows up anywhere, an interval from too few subjects leaked. */
export const ODD_CI: [number, number] = [0.4321, 0.8765];

const HOSTILE_URLS = [
  "s3://clipcart-private/bench/S01/closeup.webp",
  "https://clipcart-private.s3.amazonaws.com/bench/S01/x.webp?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA",
  "/bench/fixture-quick/S01__x.webp?X-Amz-Signature=deadbeef",
  "/bench/fixture-quick/../../subjects-private/S01.webp",
  "/bench/../../etc/passwd.webp",
  "javascript:alert(document.domain)//.webp",
  "data:image/webp;base64,UklGRg==",
  "https://evil.example/bench/fixture-quick/x.webp",
  "//evil.example/bench/fixture-quick/x.webp",
  "http://localhost:3001/bench/fixture-quick/S01__closeup-1__sdxl__prompt_only__1001.webp",
  "/bench/fixture-quick/sub/dir/x.webp",
  "\\\\evil.example\\share\\x.webp",
  "/bench/fixture-quick/x.png",
  " /bench/fixture-quick/x.webp",
];

/** The hostile-but-publishable run: everything bad is in places the gate must drop. */
// The name argument is kept for callers; the summary spoofs its own name on purpose.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function goodHostileSummary(name: string): Any {
  const s: Any = clone(fixture);
  s.name = "summary-name-ignored";
  const base = s.samples[1];
  // Samples of private / dev subjects (valid committed-looking paths).
  s.samples.push(
    { ...base, subjectCode: "S101", thumbUrl: "/bench/fixture-quick/S101__closeup-1__sdxl__prompt_only__1001.webp" },
    { ...base, subjectCode: "S90", thumbUrl: "/bench/fixture-quick/S90__closeup-1__sdxl__prompt_only__1001.webp" },
    { ...base, faceMethod: "reference", subjectCode: "S101", thumbUrl: "/bench/fixture-quick/ref-S101.webp" },
  );
  // Public subject, but every kind of bad link.
  for (const u of HOSTILE_URLS) s.samples.push({ ...base, thumbUrl: u });
  // Public subject, but method not in this run (incl. HTML).
  s.samples.push({ ...base, faceMethod: "lora", thumbUrl: "/bench/fixture-quick/S01__lora.webp", promptId: "LBH1-UNKNOWN-lora" });
  s.samples.push({ ...base, faceMethod: "<script>LBH1-UNKNOWN</script>", thumbUrl: "/bench/fixture-quick/S01__x2.webp" });
  // Subject-code look-alikes.
  for (const code of ["s01", "S01 ", "S001", "S1", ""]) s.samples.push({ ...base, subjectCode: code, thumbUrl: "/bench/fixture-quick/S01__y.webp", promptId: "LBH1-UNKNOWN-code" });
  // Unknown keys everywhere.
  s.samples[0].storageKey = "s3://clipcart-private/bench/S101/full.webp";
  s.samples[0].signedUrl = "https://x.s3.amazonaws.com/a?X-Amz-Signature=1";
  s.privateSubjects = ["S101", "S90"];
  s.storageKeys = ["bench/S101/LBH1-UNKNOWN.webp"];
  s.localReportPath = "C:\\Users\\owner\\AppData\\Local\\clipcart\\bench\\subjects-private\\S101";
  s["LBH1-UNKNOWN-top"] = true;
  s.leaderboard[0].subjects = ["S101", "S90"];
  s.leaderboard[0].perSubject = { S101: 0.9 };
  s.threshold.rawScores = [{ subject: "S101", score: 0.5 }];
  s.config.privateSubjectCodes = ["S101", "S90"];
  s.config.localDir = "C:\\Users\\owner\\AppData\\Local\\clipcart\\bench\\subjects-private\\S101";
  s.config.notes = ["LBH1-UNKNOWN-notes"];
  s.config.overrides = { subjects: "S101,S90" };
  s.byCategory[0].subjects = ["S90"];
  s.pools[0].subjectCodes = ["S101"];
  s.pairedDiff[0].perSubject = { S101: 1 };
  // XSS in strings that are legitimately public (must be escaped, never executed).
  s.gpuType = XSS.gpuType;
  s.costBasis = XSS.costBasis;
  s.subjectSet = XSS.subjectSet;
  s.promptSetVersion = XSS.promptSetVersion;
  s.headline = XSS.headline;
  s.flags = [...s.flags, XSS.flag];
  // A sample with an HTML category / prompt id is dropped by the gate (unknown category). An unknown
  // byCategory entry would refuse the whole run, so it is tested on its own in h1-unit.
  s.samples.push({ ...base, category: XSS.sampleCategory, promptId: XSS.samplePrompt, thumbUrl: "/bench/fixture-quick/S01__xss.webp" });
  return s;
}

/** Sets every *Ci95 in a row to ODD_CI. */
export function oddCis(row: Any) {
  for (const k of Object.keys(row)) if (k.endsWith("Ci95")) row[k] = [...ODD_CI];
}

export type H1State = { ts: number; ids: Record<string, string>; names: Record<string, string>; refusedInserts: Record<string, string> };

type Ins = { publishedAt?: string; noFinish?: boolean; mode?: string; status?: string; published: boolean; dirty?: boolean; finishedAt?: string; summary?: unknown; rawSummary?: string; notes?: string; dbConfig?: unknown };

export async function insertRun(sql: postgres.Sql, name: string, o: Ins): Promise<string> {
  const summaryExpr = o.rawSummary !== undefined ? sql`${o.rawSummary}::text::jsonb` : o.summary === undefined || o.summary === null ? sql`null` : sql`${sql.json(o.summary as never)}`;
  const [row] = await sql<{ id: string }[]>`
    insert into eval_runs (name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, calibration, config,
                           config_sha256, gpu_type, cost_basis, image_count, summary, published, published_at, finished_at, notes)
    values (${name}, ${o.mode ?? "quick"}, ${o.status ?? "done"}, ${fixture.gitCommit}, ${o.dirty ?? false}, 'v1', 'subjects-v1',
            ${sql.json({ arcface: 0.31, note: "LBH1-DBCOL-calibration" })},
            ${sql.json((o.dbConfig ?? { subjects: ["S101", "S90"], localDir: "LBH1-DBCONFIG" }) as never)},
            ${"LBH1-DBCOL-sha-" + name}, 'LBH1-DBCOL-gpu', 'LBH1-DBCOL-cost', 128, ${summaryExpr},
            ${o.published}, ${o.published ? (o.publishedAt ? sql`${o.publishedAt}::timestamptz` : sql`now()`) : null}, ${o.noFinish ? null : (o.finishedAt ?? "2025-01-01T00:00:00Z")}::timestamptz,
            ${o.notes ?? "LBH1-DBNOTES private notes about S101"})
    returning id`;
  return row.id;
}

export function saveState(s: H1State) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 1));
}

export function state(): H1State {
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
}

export function hasState() {
  return fs.existsSync(STATE_FILE);
}

/** Deletes exactly the rows this tester created (by id, and only if the name still carries our prefix). */
export async function deleteOwn(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const sql = db();
  try {
    const rows = await sql`delete from eval_runs where id = any(${ids}::uuid[]) and name like ${PREFIX + "%"} returning id`;
    return rows.length;
  } finally {
    await sql.end();
  }
}

/** Every leaf string of a JSON value plus its keys (for leak checks). */
export function allText(v: unknown): string {
  return JSON.stringify(v);
}
