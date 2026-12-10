/**
 * Hostile cloud-first, against a real web server on :3000 (monthly budget CLOSED, fake wake on loopback, dev DB).
 * Nothing here can be queued (the gate is closed), the LoRA Train button is never clicked, and every row belongs to
 * an e2e-hcf-*@test.clipcart.local user deleted by exact email afterwards.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FakeWake } from "../support/fake-wake";
import { closeDb, seedPhoto, sql, userIdOf } from "../support/modal-db";
import { axeAvailable, fmtAxe, seriousAxe } from "../leaderboard-hardening/ui/h3-helpers";

const email = testEmail("hcf-");
const fake = new FakeWake(3198);
let api: APIRequestContext;
let userId = "";
let charId = "";
let photoId = "";



test.beforeAll(async ({ playwright, baseURL }) => {
  await fake.start();
  api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  expect((await api.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "HCF" } })).status()).toBe(200);
  const ch = await api.post("/api/v1/characters", { data: { name: "HCF Char", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(ch.status(), await ch.text()).toBe(201);
  charId = (await ch.json()).id;
  userId = await userIdOf(email);
  for (let i = 0; i < 16; i++) await seedPhoto(userId, charId); // accepted, role train: enough for a LoRA
  const [p] = await sql()<{ id: string }[]>`select id from character_photos where character_id = ${charId} limit 1`;
  photoId = p.id;
});

test.afterAll(async () => {
  await api?.dispose();
  await deleteTestUsers([email]);
  await closeDb();
  await fake.close();
});

async function login(page: Page) {
  const r = await page.request.post("/api/auth/sign-in/email", { data: { email, password: "password123" } });
  expect(r.status()).toBe(200);
}

test("/me.capacity says paused_budget (monthly) with the next UTC month as reset", async () => {
  const r = await api.get("/api/v1/me");
  expect(r.status(), await r.text()).toBe(200);
  const me = await r.json();
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  expect(me.capacity).toMatchObject({ state: "paused_budget", budget: "monthly", resetsAt: next });
  expect(me.capacity.message).toMatch(/month/i);
  const ws = await (await api.get("/api/v1/worker-status")).json();
  expect(ws.state).toBe("paused_budget");
});

test("POST /generations: 429 GLOBAL_MONTHLY_BUDGET problem body + Retry-After, nothing queued, no wake", async () => {
  const before = fake.records.length;
  const res = await api.post("/api/v1/generations", { data: { characterId: charId, prompt: "hcf gate" } });
  expect(res.status()).toBe(429);
  const body = await res.json();
  expect(body.code ?? body.type).toMatch(/GLOBAL_MONTHLY_BUDGET|global-monthly-budget/);
  expect(JSON.stringify(body)).toContain("resetsAt");
  const retry = Number(res.headers()["retry-after"]);
  expect(retry).toBeGreaterThan(0);
  expect(retry).toBeLessThanOrEqual(31 * 86400);
  const [{ n }] = await sql()<{ n: number }[]>`select count(*)::int n from generations where user_id = ${userId}`;
  expect(n).toBe(0);
  await new Promise((r) => setTimeout(r, 500));
  expect(fake.records.length).toBe(before);
  // the token never shows up in an error body
  expect(JSON.stringify(body)).not.toContain("hcf-fake-wake-token");
});

test("POST /videos: 429 GLOBAL_MONTHLY_BUDGET, nothing queued", async () => {
  const res = await api.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId }, prompt: "hcf" } });
  expect(res.status()).toBe(429);
  expect(JSON.stringify(await res.json())).toMatch(/GLOBAL_MONTHLY_BUDGET|global-monthly-budget/);
  const [{ n }] = await sql()<{ n: number }[]>`select count(*)::int n from videos where user_id = ${userId}`;
  expect(n).toBe(0);
});

test("UI: Generate is disabled with the budget reason before the form is filled", async ({ page }) => {
  await login(page);
  await page.goto(`/create?characterId=${charId}`);
  const btn = page.getByTestId("generate-button");
  await expect(btn).toBeVisible();
  await expect(btn).toBeDisabled();
  await expect(page.getByText(/month's cloud GPU budget is used up/i).first()).toBeVisible();
});

test("UI: Animate is disabled with the budget reason, even after the prompt is filled", async ({ page }) => {
  await login(page);
  await page.goto(`/videos/new?characterId=${charId}&photoId=${photoId}`);
  const btn = page.getByTestId("animate-submit");
  await expect(btn).toBeVisible();
  await page.getByTestId("animate-prompt").fill("subtle motion");
  const reason = page.getByText(/budget is used up/i).first();
  expect.soft(await reason.isVisible().catch(() => false), "no budget reason shown on the Animate form").toBe(true);
  await expect(btn, "Animate stays enabled while the monthly budget is used up").toBeDisabled({ timeout: 3000 });
});

test("UI: LoRA Train is disabled with the budget reason (never clicked)", async ({ page }) => {
  await login(page);
  await page.goto(`/characters/${charId}`);
  const btn = page.getByTestId("lora-train");
  await expect(btn).toBeVisible();
  const blocked = (await page.getByTestId("lora-blocked").textContent().catch(() => "")) ?? "";
  await expect(btn, `Train enabled while the monthly budget is used up (blocked text: "${blocked}")`).toBeDisabled({ timeout: 3000 });
});

const STATES = ["on_demand", "starting", "busy", "warm", "paused_budget", "paused_owner", "unavailable"] as const;
for (const scheme of ["light", "dark"] as const) {
  test(`badge: every state renders its words, no laptop words, axe clean (${scheme})`, async ({ page }) => {
    test.skip(!axeAvailable(), "axe-core not installed");
    await login(page);
    await page.emulateMedia({ colorScheme: scheme });
    let state: string = STATES[0];
    await page.route("**/api/v1/worker-status", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mode: "modal", state, lastSeenAt: null }) }));
    const failures: string[] = [];
    for (const s of STATES) {
      state = s;
      await page.goto("/gallery");
      const badge = page.getByTestId("worker-status").first();
      await expect(badge).toHaveAttribute("data-state", s);
      const text = `${await badge.textContent()} ${await badge.getAttribute("title")} ${await badge.getAttribute("aria-label")}`;
      if (/laptop/i.test(text)) failures.push(`${s}: ${text}`);
      const v = await seriousAxe(page, { include: '[data-testid="worker-status"]' });
      if (v.length) failures.push(`${s}: ${fmtAxe(v)}`);
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });
}
