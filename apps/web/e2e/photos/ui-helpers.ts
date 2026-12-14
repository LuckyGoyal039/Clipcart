/**
 * Hostile tester 2 helpers: one signed-up e2e-h2-* user per Playwright worker, a theme option,
 * console-error capture on every page, API-side character creation, and SQL seeding through the
 * app's own fake analyzer (support/fake-analyzer.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { test as base, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers } from "../support/cleanup";
import { FakeAnalyzer, type Claim, type Outcome, type PhotoRow } from "../support/fake-analyzer";
import { postCharacter } from "../support/seed";
import { RUN_ID } from "../support/run-id";

export { expect };
export const FIXTURE_A = path.resolve(__dirname, "../../../../ai_worker/core/tests/fixtures/synthetic_face_a.webp");
export const FIXTURE_B = path.resolve(__dirname, "../../../../ai_worker/core/tests/fixtures/synthetic_face_b.webp");
export const IMAGES = path.resolve(__dirname, "images", "ui");
export const webpA = () => ({ data: fs.readFileSync(FIXTURE_A), type: "image/webp" });
export const webpB = () => ({ data: fs.readFileSync(FIXTURE_B), type: "image/webp" });
export const img = (name: string, type: string) => ({ data: fs.readFileSync(path.join(IMAGES, name)), type });

export type Theme = "light" | "dark";
export type ApiPhoto = {
  id: string;
  status: string;
  role: string;
  rejectReason: string | null;
  isReference: boolean;
  thumbnailUrl: string | null;
  analysisError: string | null;
  createdAt: string;
  contentType: string;
  analysis: { quality: number | null } | null;
};

const consoleAllow = new WeakMap<Page, RegExp[]>();
/** Lets a test that provokes errors on purpose (e.g. a mocked 500) ignore the matching console lines. */
export const allowConsole = (page: Page, re: RegExp) => consoleAllow.set(page, [...(consoleAllow.get(page) ?? []), re]);

export const h2Email = (tag: string) => `e2e-h2-${RUN_ID}-${Date.now()}-${tag}-${Math.floor(Math.random() * 1e6)}@test.clipcart.local`;

type Account = { email: string; state: Awaited<ReturnType<APIRequestContext["storageState"]>> };

let sqlClient: postgres.Sql | null = null;
export function sql(): postgres.Sql {
  if (!sqlClient) {
    loadEnvFile();
    sqlClient = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2 });
  }
  return sqlClient;
}

export const test = base.extend<
  { theme: Theme; consoleErrors: string[] },
  { account: Account; fake: FakeAnalyzer }
>({
  theme: ["light", { option: true }],
  account: [
    async ({ playwright }, use, workerInfo) => {
      const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
      const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
      const email = h2Email(`w${workerInfo.workerIndex}`);
      const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "H2 Tester" } });
      expect(res.status(), await res.text()).toBe(200);
      const state = await ctx.storageState();
      await ctx.dispose();
      await use({ email, state });
      await deleteTestUsers([email]);
      if (sqlClient) {
        await sqlClient.end();
        sqlClient = null;
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
  fake: [
    async ({}, use) => {
      const f = new FakeAnalyzer();
      await use(f);
      await f.close();
    },
    { scope: "worker" },
  ],
  storageState: async ({ account }, use) => {
    await use(account.state);
  },
  colorScheme: async ({ theme }, use) => {
    await use(theme);
  },
  consoleErrors: async ({}, use) => {
    await use([]);
  },
  page: async ({ page, theme, consoleErrors, account }, use) => {
    await page.addInitScript((t) => {
      try {
        localStorage.setItem("clipcart-theme", t);
      } catch {}
      document.cookie = `clipcart-theme=${t}; path=/`;
    }, theme);
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    page.on("dialog", (d) => void d.accept());
    await use(page);
    // Leave no waiting/running analyze job behind (the per-user queue guard counts them).
    await retireJobs(account.email);
    const allowed = consoleAllow.get(page) ?? [];
    const real = consoleErrors.filter((e) => !allowed.some((re) => re.test(e)));
    expect(real, "console errors on the page").toEqual([]);
  },
});

export async function retireJobs(email: string) {
  await sql()`
    update jobs set status = 'failed', last_error = 'h2 test done', finished_at = now()
     where type = 'analyze_photos' and status in ('waiting', 'running')
       and payload->>'characterId' in (
         select c.id::text from characters c join "user" u on u.id = c.user_id where u.email = ${email})`;
}

/** Past the 5-characters-per-user limit the extra ones are seeded over SQL (support/seed.ts). */
export async function newCharacter(req: APIRequestContext, name: string): Promise<string> {
  return postCharacter(req, name);
}

/** Presigned upload + complete (the same three steps the browser makes). */
export async function upload(req: APIRequestContext, characterId: string, files: { data: Buffer; type: string }[]) {
  const res = await req.post(`/api/v1/characters/${characterId}/photos/uploads`, {
    data: { files: files.map((f, i) => ({ fileName: `f${i}`, contentType: f.type, sizeBytes: f.data.length })) },
  });
  expect(res.status(), await res.text()).toBe(201);
  const { uploads } = (await res.json()) as { uploads: { photoId: string; uploadUrl: string; headers: Record<string, string> }[] };
  for (const [i, u] of uploads.entries()) {
    const put = await req.fetch(u.uploadUrl, { method: "PUT", data: files[i].data, headers: u.headers });
    expect(put.ok(), `PUT ${put.status()}`).toBeTruthy();
  }
  const ids = uploads.map((u) => u.photoId);
  const done = await req.post(`/api/v1/characters/${characterId}/photos/complete`, { data: { photoIds: ids } });
  expect(done.status(), await done.text()).toBe(202);
  return { ids, jobId: (await done.json()).jobId as string };
}

/** A character with `files` uploaded (all waiting for the check). */
export async function characterWith(page: Page, name: string, files: { data: Buffer; type: string }[]) {
  const id = await newCharacter(page.request, name);
  const { ids, jobId } = await upload(page.request, id, files);
  return { id, ids, jobId };
}

export async function apiPhotos(req: APIRequestContext, characterId: string): Promise<ApiPhoto[]> {
  const res = await req.get(`/api/v1/characters/${characterId}/photos`);
  expect(res.status()).toBe(200);
  return (await res.json()).data;
}

export async function apiCharacter(req: APIRequestContext, characterId: string) {
  const res = await req.get(`/api/v1/characters/${characterId}`);
  expect(res.status()).toBe(200);
  return res.json();
}

/** Claims the character's job with the fake and writes `outcomes` (by photo id; default accepted). */
export async function settle(fake: FakeAnalyzer, characterId: string, outcomes: Record<string, Outcome> = {}): Promise<Claim> {
  const claim = await fake.claim(characterId);
  expect(claim.realWorker, "a real worker took an e2e-h2 job during the fake suite").toBe(false);
  await fake.release(claim, (p: PhotoRow) => outcomes[p.id] ?? { status: "accepted" });
  return claim;
}

/** Seeds a final face-check failure: photo back to `uploaded` with analysis.error (worker reset_analyzing). */
export async function seedCheckFailed(characterId: string, photoId: string, code = "STORAGE_ERROR") {
  await sql()`update jobs set status = 'failed', last_error = ${code}, finished_at = now()
               where type = 'analyze_photos' and status in ('waiting','running') and payload->>'characterId' = ${characterId}`;
  await sql()`update character_photos set status = 'uploaded', reject_reason = null,
                 analysis = ${sql().json({ v: "a1", error: code })}
               where id = ${photoId} and character_id = ${characterId}`;
}

/** Deletes ask in a confirm dialog (role=alertdialog); this presses its Delete button. */
export const confirmDelete = (page: Page) => page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();

export const photoLi = (page: Page, id: string) => page.locator(`[data-testid="photo-list"] li[data-photo-id="${id}"]`);
export const statusOf = (page: Page, id: string) => photoLi(page, id).getByTestId("photo-status");

export const isPhotosGet = (url: string, method: string) => method === "GET" && /\/api\/v1\/characters\/[0-9a-f-]{36}\/photos$/.test(new URL(url).pathname);

/** WCAG contrast of an element's text against its composited background (same method as the app's own spec). */
export async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const chain: string[] = [];
    for (let n: Element | null = node; n; n = n.parentElement) chain.push(getComputedStyle(n).backgroundColor);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1, 1);
    for (const bg of chain.reverse()) {
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, 1, 1);
    }
    const bg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    ctx.fillStyle = getComputedStyle(node).color;
    ctx.fillRect(0, 0, 1, 1);
    const fg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

export async function expectReadable(loc: Locator, min = 3) {
  const n = await loc.count();
  expect(n).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) expect(await contrast(loc.nth(i)), `contrast of #${i}`).toBeGreaterThanOrEqual(min);
}

export async function expectTheme(page: Page, theme: Theme) {
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

/** A7 on API data. */
export function expectedReference(list: ApiPhoto[]): string | null {
  const train = list.filter((p) => p.status === "accepted" && p.role !== "holdout");
  train.sort(
    (x, y) =>
      (y.analysis?.quality ?? -1) - (x.analysis?.quality ?? -1) ||
      Date.parse(x.createdAt) - Date.parse(y.createdAt) ||
      (x.id < y.id ? -1 : 1),
  );
  return train[0]?.id ?? null;
}
