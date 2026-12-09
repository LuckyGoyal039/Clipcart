/**
 * PAID, opt-in (E2E_MODAL_REAL=1): the whole flow on the REAL Modal dev deployment, no laptop worker anywhere.
 * Photo upload -> analyze_photos on the Modal CPU pool -> generate on the Modal L4 -> the image is visible.
 *
 * Needs: a web server whose MODAL_WAKE_URL / MODAL_WAKE_TOKEN point at the dev deployment (ops deploy --env dev
 * saves both in %LOCALAPPDATA%\clipcart\modal-wake-dev.env), the dev DB, and a dev Secret whose CLAIM_EMAIL_LIKE
 * (if set) matches e2e-cf-%@test.clipcart.local. Spend: the usage_events ledger must not grow by more than
 * E2E_MAX_SPEND_USD (default 0.50) during the test; a cold L4 image is about $0.03-0.05.
 * Run: E2E_MODAL_REAL=1 E2E_BASE_URL=http://localhost:3003 pnpm exec playwright test --project=modal-real
 */
import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FIXTURE, signUp } from "../support/flow";

const REAL = process.env.E2E_MODAL_REAL === "1";
const MAX_SPEND = Number(process.env.E2E_MAX_SPEND_USD ?? "0.50");
const email = testEmail("cf-");

test.skip(!REAL, "paid: set E2E_MODAL_REAL=1 to run against the Modal dev deployment");

function sql() {
  loadEnvFile();
  return postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
}

async function ledgerTotal(): Promise<number> {
  const db = sql();
  try {
    const [r] = await db<{ usd: string }[]>`select coalesce(sum(cost_usd), 0)::text as usd from usage_events`;
    return Number(r.usd);
  } finally {
    await db.end();
  }
}

test.afterAll(async () => {
  if (REAL && !process.env.E2E_KEEP_DATA) await deleteTestUsers([email]);
});

test("photo check and image both run on Modal and the image shows", async ({ page }) => {
  test.setTimeout(15 * 60_000);
  const before = await ledgerTotal();
  const t0 = Date.now();

  await signUp(page, email);
  // The badge is the cloud badge: on demand / starting / ready / busy, never a laptop state.
  const badge = page.getByTestId("worker-status").first();
  await expect(badge).toHaveAttribute("data-state", /^(on_demand|starting|warm|busy)$/);

  await page.goto("/characters/new");
  await page.getByTestId("character-name-input").fill("Cloud First");
  await page.getByTestId("consent-checkbox").check({ force: true });
  await page.getByTestId("photo-input").setInputFiles(FIXTURE);
  await expect(page.locator('[data-testid="upload-grid"] li[data-status="ready"]')).toHaveCount(1);
  await page.getByTestId("create-character").click();
  await page.waitForURL(/\/characters\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const tUpload = Date.now();

  // analyze_photos on the Modal CPU pool (cold container + face models: well under 3 minutes)
  await expect(page.locator('[data-testid="photo-status"][data-status="accepted"]')).toHaveCount(1, { timeout: 180_000 });
  await expect(page.getByTestId("readiness-state")).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  const tChecked = Date.now();

  await page.getByTestId("prompt-input").fill("portrait photo of a person in a sunlit park, 50mm, natural light");
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/generations") && r.request().method() === "POST"),
    page.getByTestId("generate-button").click(),
  ]);
  expect(res.status()).toBe(202);
  const gen = (await res.json()) as { id: string };
  const card = page.locator(`[data-testid="generation-card"][data-generation-id="${gen.id}"]`);
  await expect(card).toHaveAttribute("data-status", "succeeded", { timeout: 10 * 60_000 });
  await expect(card.getByTestId("generated-image")).toBeVisible();
  const tImage = Date.now();

  // Where it ran: the photo check on the CPU pool, the image on the L4 pool, both charged to the ledger.
  const db = sql();
  try {
    const jobs = await db<{ type: string; status: string; locked_by: string | null; result: Record<string, unknown> | null }[]>`
      select j.type, j.status, j.locked_by, j.result from jobs j
       where (j.payload->>'generationId') = ${gen.id}
          or (j.payload->>'characterId') in (select c.id::text from characters c join "user" u on u.id = c.user_id where u.email = ${email})`;
    const analyze = jobs.filter((j) => j.type === "analyze_photos" && j.status === "done");
    const generate = jobs.find((j) => j.type === "generate");
    expect(analyze.length).toBeGreaterThan(0);
    expect(generate?.status).toBe("done");
    expect(generate?.result?.pipeline).toBe("modal");
    expect(generate?.result?.gpuType).toBe("L4");
    const rows = await db<{ kind: string; gpu_type: string; usd: string }[]>`
      select kind, gpu_type, sum(cost_usd)::text as usd from usage_events
       where user_id = (select id from "user" where email = ${email}) group by kind, gpu_type`;
    expect(rows.map((r) => `${r.kind}/${r.gpu_type}`).sort()).toEqual(["analyze_photos/cpu", "generate/L4"]);
    const [g] = await db<{ cost_usd: string | null; cold_start_ms: number | null; run_ms: number | null }[]>`
      select cost_usd::text, cold_start_ms, run_ms from generations where id = ${gen.id}`;
    expect(Number(g.cost_usd)).toBeGreaterThan(0);
    test.info().annotations.push({
      type: "timing",
      description: JSON.stringify({
        signUpToUploadS: Math.round((tUpload - t0) / 1000),
        photoCheckS: Math.round((tChecked - tUpload) / 1000),
        generateS: Math.round((tImage - tChecked) / 1000),
        coldStartMs: g.cold_start_ms,
        runMs: g.run_ms,
        generationCostUsd: g.cost_usd,
        byKind: rows,
      }),
    });
  } finally {
    await db.end();
  }

  const spent = (await ledgerTotal()) - before;
  test.info().annotations.push({ type: "spend", description: `ledger delta ${spent.toFixed(6)} USD (cap ${MAX_SPEND})` });
  expect(spent).toBeLessThanOrEqual(MAX_SPEND);
});
