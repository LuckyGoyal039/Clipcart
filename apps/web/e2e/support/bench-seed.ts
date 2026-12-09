/**
 * Throwaway test-bench runs for the leaderboard e2e. Every run is named `e2e-lb-<ts>-<kind>` and
 * removed by prefix afterwards (`deleteBenchRuns()`; results cascade). The summaries are the fake
 * fixture run (src/lib/leaderboard/fixture-run.json), with sample thumbnails under
 * /bench/e2e-lb-fixture/ that the specs serve with page.route() (nothing is committed to public/).
 */
import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import fixture from "../../src/lib/leaderboard/fixture-run.json";

export const BENCH_PREFIX = "e2e-lb-";
export const THUMB_SLUG = "e2e-lb-fixture";
/** Strings that must never reach a public page or response. */
export const SECRET_MARKERS = ["S101", "S90", "X-Amz", "UNPUBLISHED-MARKER", "SMOKE-MARKER", "LOCAL-VARIANT-MARKER", "secret_method"];

export type Seeded = { published: string; publishedOlder: string; unpublished: string; smoke: string; localVariant: string; names: Record<string, string> };

const STATE_FILE = path.join(__dirname, "..", "..", "test-results", "bench-seed.json");

function sql() {
  loadEnvFile();
  return postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
}

type Summary = typeof fixture;

function summary(name: string, edit: (s: Summary) => void = () => {}) {
  const s = JSON.parse(JSON.stringify(fixture)) as Summary;
  s.name = name;
  s.samples = s.samples.map((x) => ({ ...x, thumbUrl: x.thumbUrl.replace("/bench/fixture-quick/", `/bench/${THUMB_SLUG}/`) }));
  // What a buggy or hostile summary could carry: a local consented person, the dev subject and a
  // signed storage link. The public reader must drop all three.
  const base = s.samples[1];
  s.samples.push(
    { ...base, subjectCode: "S101", thumbUrl: `/bench/${THUMB_SLUG}/S101__closeup-1.webp` },
    { ...base, subjectCode: "S90", thumbUrl: `/bench/${THUMB_SLUG}/S90__closeup-1.webp` },
    { ...base, thumbUrl: "https://example-bucket.invalid/bench/x.webp?X-Amz-Signature=deadbeef" },
  );
  edit(s);
  return s;
}

export async function seedBenchRuns(): Promise<Seeded> {
  const db = sql();
  const ts = Date.now();
  const names = {
    published: `${BENCH_PREFIX}${ts}-pub`,
    publishedOlder: `${BENCH_PREFIX}${ts}-pub-older`,
    unpublished: `${BENCH_PREFIX}${ts}-unpub`,
    smoke: `${BENCH_PREFIX}${ts}-smoke`,
    localVariant: `${BENCH_PREFIX}${ts}-local`,
  };
  try {
    const insert = async (name: string, o: { mode?: string; published: boolean; finishedAgo: string; summary: unknown }) => {
      const [row] = await db<{ id: string }[]>`
        insert into eval_runs (name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, calibration, config,
                               config_sha256, gpu_type, cost_basis, image_count, summary, published, published_at, finished_at)
        values (${name}, ${o.mode ?? "quick"}, 'done', ${fixture.gitCommit}, false, 'v1', 'subjects-v1', ${db.json({ arcface: 0.31 })},
                ${db.json({ e2e: true })}, ${"e2e-" + name}, 'e2e', ${fixture.costBasis}, 128, ${db.json(o.summary as never)},
                ${o.published}, ${o.published ? db`now()` : null}, now() - ${o.finishedAgo}::interval)
        returning id`;
      return row.id;
    };
    const published = await insert(names.published, { published: true, finishedAgo: "0 seconds", summary: summary(names.published) });
    const localVariant = await insert(names.localVariant, {
      published: true,
      finishedAgo: "1 hour",
      summary: summary(names.localVariant, (s) => {
        s.variant = "local";
        s.headline = "LOCAL-VARIANT-MARKER";
      }),
    });
    const publishedOlder = await insert(names.publishedOlder, {
      published: true,
      finishedAgo: "1 day",
      summary: summary(names.publishedOlder, (s) => {
        s.subjectCount = 5;
      }),
    });
    const unpublished = await insert(names.unpublished, {
      published: false,
      finishedAgo: "0 seconds",
      summary: summary(names.unpublished, (s) => {
        s.headline = "UNPUBLISHED-MARKER";
        s.leaderboard[0].faceMethod = "secret_method";
      }),
    });
    // The publish CHECK constraint forbids a published smoke run, so this one stays unpublished.
    const smoke = await insert(names.smoke, { mode: "smoke", published: false, finishedAgo: "0 seconds", summary: summary(names.smoke, (s) => (s.headline = "SMOKE-MARKER")) });
    const seeded = { published, publishedOlder, unpublished, smoke, localVariant, names };
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(seeded, null, 1));
    return seeded;
  } finally {
    await db.end();
  }
}

export function seeded(): Seeded {
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
}

export async function deleteBenchRuns(): Promise<number> {
  const db = sql();
  try {
    const rows = await db`delete from eval_runs where name like ${BENCH_PREFIX + "%"} returning id`;
    return rows.length;
  } finally {
    await db.end();
  }
}

/** Published runs that are NOT ours (a real run makes the empty-state check meaningless). */
export async function otherPublishedRuns(): Promise<number> {
  const db = sql();
  try {
    const [r] = await db<{ n: number }[]>`select count(*)::int as n from eval_runs where published and name not like ${BENCH_PREFIX + "%"}`;
    return r.n;
  } finally {
    await db.end();
  }
}

const HUES: Record<string, number> = { ref: 28, instantid: 16, prompt_only: 215 };

/** Serves /bench/e2e-lb-fixture/* thumbnails (SVG placeholders, 256 px) for this page. */
export async function serveFixtureThumbs(page: Page) {
  await page.route(`**/bench/${THUMB_SLUG}/**`, async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    const kind = file.startsWith("ref-") ? "ref" : file.includes("__instantid__") ? "instantid" : "prompt_only";
    const h = HUES[kind];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h} 55% 62%)"/><stop offset="1" stop-color="hsl(${(h + 50) % 360} 45% 24%)"/></linearGradient></defs><rect width="256" height="256" fill="url(#g)"/><ellipse cx="128" cy="104" rx="44" ry="54" fill="hsl(${h} 35% 85% / .6)"/><rect x="60" y="170" width="136" height="110" rx="56" fill="hsl(${h} 35% 85% / .45)"/></svg>`;
    await route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg });
  });
}
