/**
 * PAID, opt-in (E2E_MODAL_REAL=1): a talking video on the REAL Modal dev deployment. The photo check runs on the CPU
 * pool, then the talking job on the media pool with the engines named by the dev Secret (E2E_TTS_ENGINE /
 * E2E_TALKING_ENGINE tell the test which ones to expect): kokoro_modal speaks on the real-models app's CPU
 * container (one extra "cpu" ledger row), ditto_modal animates on its L4 (one extra "L4" row). Every row of the job is
 * kind generate_talking. The dev server needs TALKING_ENABLED=true. Spend capped like cloud-flow.spec.ts.
 * Run: E2E_MODAL_REAL=1 E2E_TTS_ENGINE=kokoro_modal E2E_TALKING_ENGINE=audiopulse E2E_BASE_URL=http://localhost:3003 \
 *        pnpm exec playwright test --project=modal-real cloud-talking
 */
import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FIXTURE, signUp } from "../support/flow";

const REAL = process.env.E2E_MODAL_REAL === "1";
const TTS = process.env.E2E_TTS_ENGINE ?? "tones";
const TALKER = process.env.E2E_TALKING_ENGINE ?? "audiopulse";
const MAX_SPEND = Number(process.env.E2E_MAX_SPEND_USD ?? "0.50");
const email = testEmail("cf-");
const SCRIPT = "Hello! I am speaking from the cloud today. Thanks for watching this short clip.";

test.skip(!REAL, "paid: set E2E_MODAL_REAL=1 to run against the Modal dev deployment");

function sql() {
  loadEnvFile();
  return postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
}

test.afterAll(async () => {
  if (REAL && !process.env.E2E_KEEP_DATA) await deleteTestUsers([email]);
});

test(`a talking video (${TTS} + ${TALKER}) runs on the Modal media pool`, async ({ page }) => {
  test.setTimeout(15 * 60_000);
  const db = sql();
  try {
    const [{ usd: before }] = await db<{ usd: string }[]>`select coalesce(sum(cost_usd), 0)::text as usd from usage_events`;
    await signUp(page, email);
    await page.goto("/characters/new");
    await page.getByTestId("character-name-input").fill("Cloud Talk");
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
    const res = await page.request.post("/api/v1/videos/talking", {
      data: { source: { kind: "character_photo", photoId: photo.id }, script: SCRIPT, voice: "en_us_female", aspect: "square" },
    });
    expect(res.status(), await res.text()).toBe(202);
    const video = (await res.json()) as { id: string };

    let last: { status: string; error?: unknown } = { status: "queued" };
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

    const [v] = await db<{ kind: string; engine: string | null; tts_engine: string | null; gpu_type: string | null; run_ms: number | null; audio_duration_ms: number | null }[]>`
      select kind, engine, tts_engine, gpu_type, run_ms, audio_duration_ms from videos where id = ${video.id}`;
    expect(v.kind).toBe("talking");
    expect(v.engine ?? "").toContain(TALKER);
    expect(v.tts_engine ?? "").toContain(TTS);
    expect(v.gpu_type).toBe(TALKER === "ditto_modal" ? "L4" : "cpu");
    const [job] = await db<{ id: string; status: string; locked_by: string | null }[]>`
      select id, status, locked_by from jobs where type = 'generate_talking' and payload->>'videoId' = ${video.id}`;
    expect(job.status).toBe("done");
    const rows = await db<{ kind: string; gpu_type: string; gpu_seconds: string; usd: string }[]>`
      select kind, gpu_type, gpu_seconds::text, cost_usd::text as usd from usage_events where job_id = ${job.id}`;
    expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(["generate_talking"]));
    const expected = ["cpu", ...(TTS === "kokoro_modal" ? ["cpu"] : []), ...(TALKER === "ditto_modal" ? ["L4"] : [])].sort();
    expect(rows.map((r) => r.gpu_type).sort()).toEqual(expected);
    const [{ usd: after }] = await db<{ usd: string }[]>`select coalesce(sum(cost_usd), 0)::text as usd from usage_events`;
    const spent = Number(after) - Number(before);
    const jobUsd = rows.reduce((s, r) => s + Number(r.usd), 0);
    test.info().annotations.push({
      type: "timing",
      description: JSON.stringify({ tts: v.tts_engine, engine: v.engine, gpuType: v.gpu_type, audioMs: v.audio_duration_ms,
        clipS: Math.round((tDone - t0) / 1000), runMs: v.run_ms, rows, jobUsd, ledgerDelta: spent }),
    });
    expect(spent).toBeLessThanOrEqual(MAX_SPEND);
  } finally {
    await db.end();
  }
});
