/**
 * Hostile tester 3: own throwaway eval_runs rows, named e2e-lbh3-<ts>-<kind>, deleted by EXACT id at
 * the end (never by prefix, never anything we did not create). Thumbnails live under
 * /bench/e2e-lbh3-fixture/ and are served with page.route() (nothing is written to public/).
 */
import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../../src/server/load-env";
import fixture from "../../../src/lib/leaderboard/fixture-run.json";

export const H3_PREFIX = "e2e-lbh3-";
export const H3_SLUG = "e2e-lbh3-fixture";
export const STATE_FILE = path.join(__dirname, "test-results", "seed.json");
export const USERS_FILE = path.join(__dirname, "test-results", "users.json");

export type H3Seeded = {
  main: string;
  unpub: string;
  smoke: string;
  few: string;
  warn: string;
  names: Record<string, string>;
};

export function sql() {
  loadEnvFile();
  return postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
}

type Summary = typeof fixture;

function summary(name: string, edit: (s: Summary) => void = () => {}): Summary {
  const s = JSON.parse(JSON.stringify(fixture)) as Summary;
  s.name = name;
  s.samples = s.samples.map((x) => ({ ...x, thumbUrl: x.thumbUrl.replace("/bench/fixture-quick/", `/bench/${H3_SLUG}/`) }));
  edit(s);
  return s;
}

export async function seedH3(): Promise<H3Seeded> {
  const db = sql();
  const ts = `${Date.now()}-${Math.floor(Math.random() * 1e5)}`;
  const names = {
    main: `${H3_PREFIX}${ts}-main`,
    unpub: `${H3_PREFIX}${ts}-unpub`,
    smoke: `${H3_PREFIX}${ts}-smoke`,
    few: `${H3_PREFIX}${ts}-few`,
    warn: `${H3_PREFIX}${ts}-warn-${"x".repeat(60)}`,
  };
  const ids: string[] = [];
  try {
    const insert = async (name: string, o: { mode?: string; published: boolean; summary: unknown; gpu?: string }) => {
      // Finished 40 days ago, so our runs never become "the newest" for the other testers' default view.
      const [row] = await db<{ id: string }[]>`
        insert into eval_runs (name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, calibration, config,
                               config_sha256, gpu_type, cost_basis, image_count, summary, published, published_at, finished_at)
        values (${name}, ${o.mode ?? "quick"}, 'done', ${fixture.gitCommit}, false, 'v1', 'subjects-v1', ${db.json({ arcface: 0.31 })},
                ${db.json({ e2e: true })}, ${"e2e-" + name}, ${o.gpu ?? "e2e"}, ${fixture.costBasis}, 128, ${db.json(o.summary as never)},
                ${o.published}, ${o.published ? db`now()` : null}, now() - interval '40 days')
        returning id`;
      ids.push(row.id);
      return row.id;
    };
    const main = await insert(names.main, { published: true, summary: summary(names.main) });
    const unpub = await insert(names.unpub, { published: false, summary: summary(names.unpub, (s) => (s.headline = "H3-UNPUBLISHED-MARKER")) });
    const smoke = await insert(names.smoke, { mode: "smoke", published: false, summary: summary(names.smoke, (s) => (s.headline = "H3-SMOKE-MARKER")) });
    const few = await insert(names.few, { published: true, summary: summary(names.few, (s) => (s.subjectCount = 2)) });
    const warn = await insert(names.warn, {
      published: true,
      gpu: "NVIDIA-GeForce-RTX-4050-Laptop-GPU-with-a-very-long-unbreakable-device-name-0123456789abcdef",
      summary: summary(names.warn, (s) => {
        s.subjectCount = 9;
        s.ciWarning = null as never;
        s.threshold.warning = true;
        s.threshold.provisional = true;
        s.rankingFlipsWithoutCopies = true;
        s.gpuType = "NVIDIA-GeForce-RTX-4050-Laptop-GPU-with-a-very-long-unbreakable-device-name-0123456789abcdef";
        // A failed generation: drop instantid's closeup sample.
        s.samples = s.samples.filter((x) => !(x.category === "closeup" && x.faceMethod === "instantid"));
        // A no-face sample.
        const pi = s.samples.findIndex((x) => x.category === "profile" && x.faceMethod === "prompt_only");
        if (pi >= 0) s.samples[pi] = { ...s.samples[pi], arcface: null, pass: false } as never;
      }),
    });
    const seeded: H3Seeded = { main, unpub, smoke, few, warn, names };
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...seeded, ids }, null, 1));
    return seeded;
  } catch (e) {
    // Undo a partial seed by exact id.
    if (ids.length) await db`delete from eval_runs where id in ${db(ids)} and name like ${H3_PREFIX + "%"}`;
    throw e;
  } finally {
    await db.end();
  }
}

export function h3(): H3Seeded {
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
}

/** Deletes exactly the rows this tester created (by id; the name check is a second safety). */
export async function deleteH3Rows(): Promise<number> {
  if (!fs.existsSync(STATE_FILE)) return 0;
  const { ids } = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as { ids: string[] };
  if (!ids?.length) return 0;
  const db = sql();
  try {
    const rows = await db`delete from eval_runs where id in ${db(ids)} and name like ${H3_PREFIX + "%"} returning id`;
    return rows.length;
  } finally {
    await db.end();
  }
}

export async function publishedCount(): Promise<number> {
  const db = sql();
  try {
    const [r] = await db<{ n: number }[]>`select count(*)::int as n from eval_runs where published`;
    return r.n;
  } finally {
    await db.end();
  }
}

export function rememberUser(email: string) {
  fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
  const list: string[] = fs.existsSync(USERS_FILE) ? JSON.parse(fs.readFileSync(USERS_FILE, "utf8")) : [];
  list.push(email);
  fs.writeFileSync(USERS_FILE, JSON.stringify(list));
}

export function rememberedUsers(): string[] {
  return fs.existsSync(USERS_FILE) ? JSON.parse(fs.readFileSync(USERS_FILE, "utf8")) : [];
}

/** Serves /bench/e2e-lbh3-fixture/* thumbnails (SVG placeholders, 256 px). */
export async function serveH3Thumbs(page: Page) {
  await page.route(`**/bench/${H3_SLUG}/**`, async (route) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#c9b8a6"/><ellipse cx="128" cy="104" rx="44" ry="54" fill="#f2e6da"/></svg>`;
    await route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg });
  });
}
