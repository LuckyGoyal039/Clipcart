/**
 * PAID, opt-in (E2E_MODAL_REAL=1): a video on the REAL Modal dev deployment. The photo check runs on the CPU
 * pool, then the video on the media pool with the engine named by the dev Secret's CLIPCART_VIDEO_ENGINE
 * (E2E_VIDEO_ENGINE tells the test which one to expect: kenburns, the default, or ltx_modal, which calls the
 * real-models app's L4 and writes an extra "L4" ledger row for it). Spend capped like cloud-flow.spec.ts.
 * Run: E2E_MODAL_REAL=1 E2E_VIDEO_ENGINE=kenburns E2E_BASE_URL=http://localhost:3003 \
 *        pnpm exec playwright test --project=modal-real cloud-video
 */
import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FIXTURE, signUp } from "../support/flow";

const REAL = process.env.E2E_MODAL_REAL === "1";
const ENGINE = process.env.E2E_VIDEO_ENGINE ?? "kenburns";
const MAX_SPEND = Number(process.env.E2E_MAX_SPEND_USD ?? "0.50");
const email = testEmail("cf-");

test.skip(!REAL, "paid: set E2E_MODAL_REAL=1 to run against the Modal dev deployment");

function sql() {
  loadEnvFile();
  return postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
}

test.afterAll(async () => {
  if (REAL && !process.env.E2E_KEEP_DATA) await deleteTestUsers([email]);
});

test(`a ${ENGINE} video runs on the Modal media pool`, async ({ page }) => {
  test.setTimeout(15 * 60_000);
  const db = sql();
  try {
    const [{ usd: before }] = await db<{ usd: string }[]>`select coalesce(sum(cost_usd), 0)::text as usd from usage_events`;
    await signUp(page, email);
    await page.goto("/characters/new");
    await page.getByTestId("character-name-input").fill("Cloud Video");
    await page.getByTestId("consent-checkbox").check({ force: true });
    await page.getByTestId("photo-input").setInputFiles(FIXTURE);
    await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(1);
    await page.getByTestId("create-character").click();
    await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    const characterId = page.url().split("/").pop()!;
    await expect(page.locator('[data-testid="photo-status"][data-status="accepted"]')).toHaveCount(1, { timeout: 180_000 });

    const photos = (await (await page.request.get(`/api/v1/characters/${characterId}/photos`)).json()) as {
      data: { id: string; status: string }[];
    };
    const photo = photos.data.find((p) => p.status === "accepted")!;
    const t0 = Date.now();
    const res = await page.request.post("/api/v1/videos", {
      data: { source: { kind: "character_photo", photoId: photo.id }, prompt: "a gentle smile, soft light", durationS: 3, motion: "zoom_in", aspect: "source" },
    });
    expect(res.status(), await res.text()).toBe(202);
    const video = (await res.json()) as { id: string };

    let last: { status: string; errorCode?: string | null } = { status: "queued" };
    await expect
      .poll(
        async () => {
          last = await (await page.request.get(`/api/v1/videos/${video.id}`)).json();
          return last.status;
        },
        { timeout: 12 * 60_000, intervals: [3_000] },
      )
      .toMatch(/^(succeeded|failed|canceled)$/);
    expect(last.status, JSON.stringify(last)).toBe("succeeded");
    const tDone = Date.now();

    const [v] = await db<{ engine: string | null; gpu_type: string | null; run_ms: number | null }[]>`
      select engine, gpu_type, run_ms from videos where id = ${video.id}`;
    expect(v.engine ?? "").toContain(ENGINE);
    const [job] = await db<{ status: string; locked_by: string | null }[]>`
      select status, locked_by from jobs where type = 'generate_video' and payload->>'videoId' = ${video.id}`;
    expect(job.status).toBe("done");
    const rows = await db<{ gpu_type: string; usd: string }[]>`
      select gpu_type, sum(cost_usd)::text as usd from usage_events
       where kind = 'generate_video' and job_id = (select id from jobs where payload->>'videoId' = ${video.id})
       group by gpu_type`;
    const kinds = rows.map((r) => r.gpu_type).sort();
    expect(kinds).toEqual(ENGINE === "ltx_modal" ? ["L4", "cpu"] : ["cpu"]);
    const [{ usd: after }] = await db<{ usd: string }[]>`select coalesce(sum(cost_usd), 0)::text as usd from usage_events`;
    const spent = Number(after) - Number(before);
    test.info().annotations.push({
      type: "timing",
      description: JSON.stringify({ engine: v.engine, gpuType: v.gpu_type, videoS: Math.round((tDone - t0) / 1000), runMs: v.run_ms, rows, ledgerDelta: spent }),
    });
    expect(spent).toBeLessThanOrEqual(MAX_SPEND);
  } finally {
    await db.end();
  }
});
