/**
 * M4 LoRA while it is switched off (LORA_ENABLED unset: the default and production until the paid GPU is on).
 * POST answers 503 TRAINING_DISABLED, nothing is listed, /me says the feature is off, and the LoRA face methods
 * stay 422 with today's message (also checked, unchanged, in generation-options and generation-validation).
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";

const email = testEmail("lora-locked-");
let c: APIRequestContext;
let charId: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  c = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  const res = await c.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Locked" } });
  expect(res.status()).toBe(200);
  const ch = await c.post("/api/v1/characters", { data: { name: "Locked LoRA", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(ch.status()).toBe(201);
  charId = (await ch.json()).id;
});

test.afterAll(async () => {
  await c?.dispose();
  await deleteTestUsers([email]);
});

test("POST is 503 TRAINING_DISABLED for every body, before validation", async () => {
  for (const data of [{ baseModel: "sdxl" }, { baseModel: "sdxl", preset: "quick" }, {}]) {
    const res = await c.post(`/api/v1/characters/${charId}/loras`, { data, headers: { "Idempotency-Key": randomUUID() } });
    expect(res.status(), JSON.stringify(data)).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("TRAINING_DISABLED");
    expect(body.detail).toMatch(/locked until the cloud GPU is switched on/);
  }
});

test("GET lists nothing and a single LoRA is 404; signed out is 401", async ({ playwright, baseURL }) => {
  const list = await c.get(`/api/v1/characters/${charId}/loras`);
  expect(list.status()).toBe(200);
  expect(await list.json()).toEqual({ data: [] });
  expect((await c.get(`/api/v1/characters/${charId}/loras/${randomUUID()}`)).status()).toBe(404);
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  expect((await anon.post(`/api/v1/characters/${charId}/loras`, { data: { baseModel: "sdxl" } })).status()).toBe(401);
  await anon.dispose();
});

test("/me: feature off, limit 2, nothing used; readiness keeps the LoRA fields off", async () => {
  const me = await (await c.get("/api/v1/me")).json();
  expect(me.features).toEqual({ loraTraining: false });
  expect(me.limits.loraTrainingsPerDay).toBe(2);
  expect(me.usageToday.loraTrainings).toBe(0);
  const ch = await (await c.get(`/api/v1/characters/${charId}`)).json();
  expect(ch.readiness.canTrainLora).toBe(false);
  expect(ch.readiness.readyLoraId).toBeNull();
});

test("LoRA face methods are still 422 at faceMethod", async () => {
  for (const faceMethod of ["lora", "lora_instantid"]) {
    const res = await c.post("/api/v1/generations", { data: { characterId: charId, prompt: "p", faceMethod } });
    expect(res.status()).toBe(422);
    const body = await res.json();
    expect(body.errors[0]).toEqual({ path: "faceMethod", message: "Only instantid and prompt_only are available right now" });
  }
});
