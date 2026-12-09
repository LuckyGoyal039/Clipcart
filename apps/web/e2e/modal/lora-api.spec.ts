/**
 * M4 LoRA API with LORA_ENABLED=true (playwright.modal.config.ts: WORKER_MODE=modal against a FAKE wake server on
 * loopback, DAILY_BUDGET_USD=1000 set explicitly). Never a real training: every training job is parked an hour
 * ahead at once and states are moved by SQL. The budget refusal is tested in Python (test_cloud_train.py and
 * test_cloud_wake_train.py), because seeding global spend into the shared database would break parallel runs.
 */
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FakeWake } from "../support/fake-wake";
import {
  generationLoraId,
  loraRow,
  parkTraining,
  seedLora,
  seedLoraPhotos,
  seedTrainJob,
  setLora,
  trainJobsOf,
  wakeStampsOfUser,
} from "../support/lora-seed";
import { closeDb, park, parkAndCancel, userIdOf } from "../support/modal-db";
import { WAKE_PORT, WAKE_TOKEN } from "../support/modal-env";

const fake = new FakeWake(WAKE_PORT);
const emails: string[] = [];

type U = { c: APIRequestContext; uid: string; email: string };

async function newUser(playwright: { request: { newContext: (o: object) => Promise<APIRequestContext> } }, baseURL: string, tag: string): Promise<U> {
  const email = testEmail(`lora-${tag}-`);
  emails.push(email);
  const c = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL } });
  const res = await c.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "LoRA Tester" } });
  expect(res.status()).toBe(200);
  return { c, uid: await userIdOf(email), email };
}

async function newCharacter(u: U, name = `LoRA ${randomUUID().slice(0, 8)}`): Promise<string> {
  const res = await u.c.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
  expect(res.status()).toBe(201);
  return (await res.json()).id as string;
}

async function train(u: U, charId: string, data: Record<string, unknown> = { baseModel: "sdxl", preset: "quick" }, key?: string) {
  const res = await u.c.post(`/api/v1/characters/${charId}/loras`, { data, headers: key ? { "Idempotency-Key": key } : {} });
  const body = await res.json();
  if (body?.id && res.status() < 300) await parkTraining(body.id);
  return { res, body };
}

test.beforeAll(async () => {
  await fake.start();
});

test.afterAll(async () => {
  await deleteTestUsers(emails);
  await closeDb();
  await fake.close();
});

test("1. ten accepted photos (8 train + 2 holdout) queue a training: 202, Location, job, wake, no generation stamp", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "ok");
  const charId = await newCharacter(u);
  await seedLoraPhotos(u.uid, charId, { train: 8, holdout: 2 });
  const ch = await (await u.c.get(`/api/v1/characters/${charId}`)).json();
  expect(ch.readiness.canTrainLora).toBe(true);
  expect(ch.readiness.readyLoraId).toBeNull();

  const { res, body } = await train(u, charId);
  expect(res.status()).toBe(202);
  expect(res.headers()["location"]).toBe(`/api/v1/characters/${charId}/loras/${body.id}`);
  expect(body).toMatchObject({ characterId: charId, baseModel: "sdxl", preset: "quick", status: "queued", progress: 0,
                               step: 0, totalSteps: 400, photoCount: 8, triggerWord: "ohwx", error: null });
  expect(JSON.stringify(body)).not.toMatch(/volume|photoIds|config/i);

  const jobs = await trainJobsOf(body.id);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].max_attempts).toBe(1);
  expect(jobs[0].payload).toEqual({ loraId: body.id, characterId: charId, userId: u.uid });

  await expect.poll(() => fake.records.filter((r) => (r.body as { loraId?: string })?.loraId === body.id).length,
                    { timeout: 15_000 }).toBe(1);
  const rec = fake.records.find((r) => (r.body as { loraId?: string })?.loraId === body.id)!;
  expect(rec.auth).toBe(`Bearer ${WAKE_TOKEN}`);
  expect(rec.body).toEqual({ loraId: body.id, reason: "train_created" });
  expect(await wakeStampsOfUser(u.uid)).toBe(0); // the training wake never writes generations.last_wake_at

  const me = await (await u.c.get("/api/v1/me")).json();
  expect(me.features).toEqual({ loraTraining: true });
  expect(me.usageToday.loraTrainings).toBe(1);
  expect(me.limits.loraTrainingsPerDay).toBe(2);

  const list = await (await u.c.get(`/api/v1/characters/${charId}/loras`)).json();
  expect(list.data.map((l: { id: string }) => l.id)).toEqual([body.id]);
});

test("2. replay is 200; a second training of the same character is 409; another character of the user is 429", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "busy");
  const a = await newCharacter(u);
  const b = await newCharacter(u);
  await seedLoraPhotos(u.uid, a, { train: 8, holdout: 2 });
  await seedLoraPhotos(u.uid, b, { train: 8, holdout: 2 });
  const key = randomUUID();
  const first = await train(u, a, { baseModel: "sdxl" }, key);
  expect(first.res.status()).toBe(202);
  expect(first.body.preset).toBe("standard"); // the default preset
  const replay = await train(u, a, { baseModel: "sdxl", preset: "quick" }, key);
  expect(replay.res.status()).toBe(200);
  expect(replay.body.id).toBe(first.body.id);
  const again = await train(u, a);
  expect(again.res.status()).toBe(409);
  expect(again.body.code).toBe("TRAINING_IN_PROGRESS");
  const other = await train(u, b);
  expect(other.res.status()).toBe(429);
  expect(other.body.code).toBe("USER_QUEUE_LIMIT");
  expect(await trainJobsOf(first.body.id)).toHaveLength(1);
});

test("3. not enough photos (9 accepted, or 7 not held out) is 409 NOT_ENOUGH_PHOTOS; a photo in check is 409", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "few");
  const nine = await newCharacter(u);
  await seedLoraPhotos(u.uid, nine, { train: 7, holdout: 2 });
  let r = await train(u, nine);
  expect(r.res.status()).toBe(409);
  expect(r.body.code).toBe("NOT_ENOUGH_PHOTOS");
  expect((await (await u.c.get(`/api/v1/characters/${nine}`)).json()).readiness.canTrainLora).toBe(false);

  const heldOut = await newCharacter(u);
  await seedLoraPhotos(u.uid, heldOut, { train: 7, holdout: 3 });
  r = await train(u, heldOut);
  expect(r.res.status()).toBe(409);
  expect(r.body.code).toBe("NOT_ENOUGH_PHOTOS");

  const checking = await newCharacter(u);
  await seedLoraPhotos(u.uid, checking, { train: 8, holdout: 2, analyzing: 1 });
  r = await train(u, checking);
  expect(r.res.status()).toBe(409);
  expect(r.body.code).toBe("PHOTOS_STILL_ANALYZING");
  expect(r.res.headers()["retry-after"]).toBe("5");
});

test("4. two trainings today is 429 USER_DAILY_LORA_LIMIT, still 429 after that character is deleted", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "daily");
  const gone = await newCharacter(u);
  await seedTrainJob(u.uid, gone);
  await seedTrainJob(u.uid, gone);
  const charId = await newCharacter(u);
  await seedLoraPhotos(u.uid, charId, { train: 8, holdout: 2 });
  let r = await train(u, charId);
  expect(r.res.status()).toBe(429);
  expect(r.body.code).toBe("USER_DAILY_LORA_LIMIT");
  expect(Number(r.res.headers()["retry-after"])).toBeGreaterThan(0);
  expect((await u.c.delete(`/api/v1/characters/${gone}`)).status()).toBe(204);
  r = await train(u, charId);
  expect(r.res.status()).toBe(429);
  expect(r.body.code).toBe("USER_DAILY_LORA_LIMIT");
  expect((await (await u.c.get("/api/v1/me")).json()).usageToday.loraTrainings).toBe(2);
});

test("5. progress is floor(100*step/total) while training, with no-store; nothing internal leaks", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "prog");
  const charId = await newCharacter(u);
  const photos = await seedLoraPhotos(u.uid, charId, { train: 8, holdout: 2 });
  const id = await seedLora(charId, photos.slice(0, 8), { status: "training", step: 300, totalSteps: 400 });
  const res = await u.c.get(`/api/v1/characters/${charId}/loras/${id}`);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe("no-store");
  const l = await res.json();
  expect(l).toMatchObject({ status: "training", step: 300, totalSteps: 400, progress: 75, photoCount: 8 });
  await setLora(id, { status: "ready", step: 400, volumePath: `u/${u.uid}/c/${charId}/${id}.safetensors` });
  const ready = await (await u.c.get(`/api/v1/characters/${charId}/loras/${id}`)).json();
  expect(ready.progress).toBe(100);
  const text = JSON.stringify(ready) + JSON.stringify(await (await u.c.get(`/api/v1/characters/${charId}`)).json());
  expect(text).not.toMatch(/safetensors|volumePath|volume_path/);
});

test("6. a LoRA generation is 409 LORA_NOT_READY before a ready LoRA, 202 with loraId after; FK and cascade", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "gen");
  const charId = await newCharacter(u);
  const photos = await seedLoraPhotos(u.uid, charId, { train: 8, holdout: 2 });
  const queued = await seedLora(charId, photos.slice(0, 8), { status: "queued", step: 0 });
  const post = (faceMethod: string) =>
    u.c.post("/api/v1/generations", { data: { characterId: charId, prompt: "e2e lora portrait", faceMethod, settings: { loraStrength: 1.1 } } });
  for (const m of ["lora", "lora_instantid"]) {
    const r = await post(m);
    expect(r.status(), m).toBe(409);
    expect((await r.json()).code).toBe("LORA_NOT_READY");
  }
  await setLora(queued, { status: "ready", step: 400, volumePath: `u/${u.uid}/c/${charId}/${queued}.safetensors` });
  const ch = await (await u.c.get(`/api/v1/characters/${charId}`)).json();
  expect(ch.readiness.readyLoraId).toBe(queued);
  const r = await post("lora_instantid");
  const g = await r.json();
  if (g?.id) await park(g.id);
  expect(r.status()).toBe(202);
  expect(g).toMatchObject({ loraId: queued, faceMethod: "lora_instantid" });
  expect(g.settings.loraStrength).toBe(1.1);
  await parkAndCancel(u.c, g.id);
  // deleting the LoRA row keeps the generation and nulls its lora_id (ON DELETE SET NULL)
  const { sql } = await import("../support/modal-db");
  await sql()`delete from loras where id = ${queued}`;
  expect(await generationLoraId(g.id)).toBeNull();
  // deleting the character removes its LoRAs (cascade)
  const other = await seedLora(charId, photos.slice(0, 8), { status: "failed" });
  expect((await u.c.delete(`/api/v1/characters/${charId}`)).status()).toBe(204);
  expect(await loraRow(other)).toBeNull();
});

test("6b. a LoRA generation needs an accepted photo like every method: 409 NOT_ENOUGH_PHOTOS / PHOTOS_STILL_ANALYZING, nothing queued", async ({ playwright, baseURL }) => {
  const u = await newUser(playwright, baseURL!, "ready");
  const post = (characterId: string, faceMethod: string) =>
    u.c.post("/api/v1/generations", { data: { characterId, prompt: "e2e lora readiness", faceMethod } });
  const gens = async (characterId: string) => {
    const { sql } = await import("../support/modal-db");
    const [r] = await sql()<{ n: number }[]>`select count(*)::int as n from generations where character_id = ${characterId}`;
    return r.n;
  };
  // A trained character whose photos were later rejected: the LoRA is still ready, but the worker has no reference.
  const rejected = await newCharacter(u);
  const rp = await seedLoraPhotos(u.uid, rejected, { train: 0, rejected: 3 });
  await seedLora(rejected, rp, { status: "ready", step: 400, userId: u.uid });
  for (const m of ["lora", "lora_instantid", "prompt_only", "instantid"]) {
    const r = await post(rejected, m);
    expect(r.status(), m).toBe(409);
    expect((await r.json()).code, m).toBe("NOT_ENOUGH_PHOTOS");
  }
  // Photos still being checked: 409 PHOTOS_STILL_ANALYZING with Retry-After, for lora too.
  const checking = await newCharacter(u);
  const cp = await seedLoraPhotos(u.uid, checking, { train: 0, analyzing: 2 });
  await seedLora(checking, cp, { status: "ready", step: 400, userId: u.uid });
  for (const m of ["lora", "lora_instantid", "prompt_only"]) {
    const r = await post(checking, m);
    expect(r.status(), m).toBe(409);
    expect((await r.json()).code, m).toBe("PHOTOS_STILL_ANALYZING");
    expect(r.headers()["retry-after"], m).toBe("5");
  }
  expect(await gens(rejected)).toBe(0);
  expect(await gens(checking)).toBe(0);
  expect(await wakeStampsOfUser(u.uid)).toBe(0);
});

test("7. other users get 404; bad bodies are 422", async ({ playwright, baseURL }) => {
  const owner = await newUser(playwright, baseURL!, "own");
  const stranger = await newUser(playwright, baseURL!, "str");
  const charId = await newCharacter(owner);
  const photos = await seedLoraPhotos(owner.uid, charId, { train: 8, holdout: 2 });
  const id = await seedLora(charId, photos.slice(0, 8), { status: "failed" });
  expect((await stranger.c.get(`/api/v1/characters/${charId}/loras/${id}`)).status()).toBe(404);
  expect((await stranger.c.get(`/api/v1/characters/${charId}/loras`)).status()).toBe(404);
  expect((await stranger.c.post(`/api/v1/characters/${charId}/loras`, { data: { baseModel: "sdxl" } })).status()).toBe(404);
  const otherChar = await newCharacter(owner);
  expect((await owner.c.get(`/api/v1/characters/${otherChar}/loras/${id}`)).status()).toBe(404);
  for (const data of [{}, { baseModel: "flux" }, { baseModel: "sdxl", preset: "huge" }, { baseModel: "sdxl", extra: 1 }]) {
    const r = await owner.c.post(`/api/v1/characters/${charId}/loras`, { data });
    expect(r.status(), JSON.stringify(data)).toBe(422);
    expect((await r.json()).code).toBe("VALIDATION_FAILED");
  }
  expect((await owner.c.get(`/api/v1/characters/${charId}/loras/not-a-uuid`)).status()).toBe(404);
});
