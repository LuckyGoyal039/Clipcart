import fs from "node:fs";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { FakeAnalyzer, noFacePng, waitForCharacterChecks, type Claim, type Outcome, type PhotoRow } from "../support/fake-analyzer";
import { FIXTURE } from "../support/flow";

/**
 * Photo analysis API: complete queues one job (idempotent), the generation guard, re-analyze,
 * the reference rule, reject reason values and cross-user 404s.
 *
 * The fake analyzer plays the worker. When a real analyzer is running it may take a job first;
 * then only what holds for both is asserted (its verdicts for these files are the fake's:
 * fixture A accepted, the flat PNG no_face).
 */
const REJECT_REASONS = ["no_face", "multiple_faces", "face_too_small", "too_blurry", "duplicate", "different_person", "unreadable"];

const emailA = testEmail("pa-api-a-");
const emailB = testEmail("pa-api-b-");
let a: APIRequestContext;
let b: APIRequestContext;
let fake: FakeAnalyzer;
const webp = fs.readFileSync(FIXTURE);
const png = fs.readFileSync(noFacePng());

type ApiPhoto = {
  id: string;
  status: string;
  role: string;
  rejectReason: string | null;
  isReference: boolean;
  createdAt: string;
  analysis: { quality: number | null } | null;
};

async function signUp(ctx: APIRequestContext, email: string) {
  const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "API Tester" } });
  expect(res.status()).toBe(200);
}

async function newCharacter(ctx: APIRequestContext, name: string): Promise<string> {
  const res = await ctx.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
  expect(res.status()).toBe(201);
  return (await res.json()).id;
}

/** Steps 1 and 2 of the upload (presigned PUT straight to storage). Returns the photo ids and the complete body. */
async function upload(ctx: APIRequestContext, characterId: string, files: { data: Buffer; type: string }[]) {
  const res = await ctx.post(`/api/v1/characters/${characterId}/photos/uploads`, {
    data: { files: files.map((f, i) => ({ fileName: `f${i}`, contentType: f.type, sizeBytes: f.data.length })) },
  });
  expect(res.status()).toBe(201);
  const { uploads } = (await res.json()) as { uploads: { photoId: string; uploadUrl: string; headers: Record<string, string> }[] };
  for (const [i, u] of uploads.entries()) {
    const put = await ctx.fetch(u.uploadUrl, { method: "PUT", data: files[i].data, headers: u.headers });
    expect(put.ok(), `PUT ${put.status()}`).toBeTruthy();
  }
  const ids = uploads.map((u) => u.photoId);
  const done = await ctx.post(`/api/v1/characters/${characterId}/photos/complete`, { data: { photoIds: ids } });
  expect(done.status()).toBe(202);
  return { ids, body: (await done.json()) as { jobId: string; photos: { id: string; status: string }[] } };
}

const generate = (ctx: APIRequestContext, characterId: string) =>
  ctx.post("/api/v1/generations", { data: { characterId, prompt: "a portrait", settings: { steps: 1, width: 768, height: 768 } } });

async function photos(ctx: APIRequestContext, characterId: string): Promise<ApiPhoto[]> {
  const res = await ctx.get(`/api/v1/characters/${characterId}/photos`);
  expect(res.status()).toBe(200);
  return (await res.json()).data;
}

/** Finish the check: the fake's verdicts if it holds the job, else wait for the real worker. */
async function settle(characterId: string, claim: Claim, decide?: (p: PhotoRow) => Outcome) {
  await fake.release(claim, decide);
  return waitForCharacterChecks((p) => a.get(p), characterId);
}

/** Rule A7 on API data: the reference is the accepted, non-holdout photo with the best quality, then the oldest. */
function expectedReference(list: ApiPhoto[]): string | null {
  const train = list.filter((p) => p.status === "accepted" && p.role !== "holdout");
  train.sort(
    (x, y) =>
      (y.analysis?.quality ?? -1) - (x.analysis?.quality ?? -1) ||
      Date.parse(x.createdAt) - Date.parse(y.createdAt) ||
      (x.id < y.id ? -1 : 1),
  );
  return train[0]?.id ?? null;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  const opts = { baseURL, extraHTTPHeaders: { Origin: baseURL! } };
  a = await playwright.request.newContext(opts);
  b = await playwright.request.newContext(opts);
  await signUp(a, emailA);
  await signUp(b, emailB);
  fake = new FakeAnalyzer();
});

test.afterAll(async () => {
  await fake?.close();
  await a?.dispose();
  await b?.dispose();
  await deleteTestUsers([emailA, emailB]);
});

test("complete queues one analyze job, a repeat returns the same job, generation waits for it", async () => {
  const charId = await newCharacter(a, "PA ready");
  const { ids, body } = await upload(a, charId, [{ data: webp, type: "image/webp" }]);
  expect(body.jobId).toMatch(/^[0-9a-f-]{36}$/);
  expect(body.photos[0].status).toMatch(/^(uploaded|analyzing|accepted)$/);

  const again = await a.post(`/api/v1/characters/${charId}/photos/complete`, { data: { photoIds: ids } });
  expect(again.status()).toBe(202);
  expect((await again.json()).jobId).toBe(body.jobId);
  expect(await fake.jobsFor(charId)).toHaveLength(1);

  const claim = await fake.claim(charId);
  if (!claim.realWorker) {
    // The fake holds the job: the photo is being checked, so generation must wait.
    const early = await generate(a, charId);
    expect(early.status()).toBe(409);
    expect((await early.json()).code).toBe("PHOTOS_STILL_ANALYZING");
    const c = await (await a.get(`/api/v1/characters/${charId}`)).json();
    expect(c.readiness).toMatchObject({ canUseInstantId: false, state: "analyzing", referencePhotoId: null });
    expect(c.photos.analyzing).toBe(1);
  }
  const ready = await settle(charId, claim);
  expect((ready as unknown as { readiness: unknown }).readiness).toMatchObject({ canUseInstantId: true, state: "ready", referencePhotoId: ids[0] });

  const ok = await generate(a, charId);
  expect(ok.status()).toBe(202);
  // Do not keep a GPU busy with test data (409 when a worker already started it).
  const cancel = await a.post(`/api/v1/generations/${(await ok.json()).id}/cancel`);
  expect([200, 409]).toContain(cancel.status());
});

test("all photos rejected: NOT_ENOUGH_PHOTOS; reject reasons are snake_case", async () => {
  const charId = await newCharacter(a, "PA rejected");
  await upload(a, charId, [{ data: png, type: "image/png" }]);
  await settle(charId, await fake.claim(charId));
  const res = await generate(a, charId);
  expect(res.status()).toBe(409);
  expect((await res.json()).code).toBe("NOT_ENOUGH_PHOTOS");
  const list = await photos(a, charId);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ status: "rejected", rejectReason: "no_face", role: "unassigned", isReference: false });
  for (const p of list) expect(p.rejectReason === null || REJECT_REASONS.includes(p.rejectReason)).toBe(true);
  const c = await (await a.get(`/api/v1/characters/${charId}`)).json();
  expect(c.readiness.state).toBe("needs_photos");
});

test("re-analyze resets photos, queues a job and validates its body", async () => {
  const charId = await newCharacter(a, "PA reanalyze");
  const { ids } = await upload(a, charId, [
    { data: webp, type: "image/webp" },
    { data: png, type: "image/png" },
  ]);
  await settle(charId, await fake.claim(charId));
  expect((await photos(a, charId)).map((p) => p.status).sort()).toEqual(["accepted", "rejected"]);

  const one = await a.post(`/api/v1/characters/${charId}/photos/analyze`, { data: { photoIds: [ids[1]] } });
  expect(one.status()).toBe(202);
  const oneBody = await one.json();
  expect(oneBody.jobId).toMatch(/^[0-9a-f-]{36}$/);
  const byId = Object.fromEntries((oneBody.photos as ApiPhoto[]).map((p) => [p.id, p]));
  expect(byId[ids[1]].status).toMatch(/^(uploaded|analyzing)$/);
  expect(byId[ids[1]].rejectReason).toBeNull();
  expect(byId[ids[0]].status).toBe("accepted");

  // A second request reuses the job while it still waits (a worker may already have taken it).
  const all = await a.post(`/api/v1/characters/${charId}/photos/analyze`);
  expect(all.status()).toBe(202);
  const allBody = await all.json();
  if (allBody.jobId !== oneBody.jobId) {
    const first = (await fake.jobsFor(charId)).find((j) => j.id === oneBody.jobId);
    expect(first?.status).not.toBe("waiting");
  }
  for (const p of allBody.photos as ApiPhoto[]) expect(p.status).toMatch(/^(uploaded|analyzing|accepted|rejected)$/);
  expect((await fake.jobsFor(charId)).filter((j) => j.status === "waiting").length).toBeLessThanOrEqual(1);

  const bad = await a.post(`/api/v1/characters/${charId}/photos/analyze`, { data: { photoIds: ["nope"], extra: 1 } });
  expect(bad.status()).toBe(422);
  const missing = await a.post(`/api/v1/characters/${charId}/photos/analyze`, {
    data: { photoIds: ["00000000-0000-4000-8000-000000000000"] },
  });
  expect(missing.status()).toBe(404);
  await settle(charId, await fake.claim(charId));
  expect((await photos(a, charId)).map((p) => p.status).sort()).toEqual(["accepted", "rejected"]);
});

test("the reference is the best-quality accepted photo that is not a holdout", async () => {
  const charId = await newCharacter(a, "PA reference");
  const { ids } = await upload(a, charId, [
    { data: webp, type: "image/webp" },
    { data: Buffer.concat([webp]), type: "image/webp" },
    { data: png, type: "image/png" },
  ]);
  // Fake: oldest 0.3, middle 0.9 but holdout, PNG accepted 0.6 -> the PNG is the reference.
  const verdicts: Record<string, Outcome> = {
    [ids[0]]: { status: "accepted", quality: 0.3 },
    [ids[1]]: { status: "accepted", role: "holdout", quality: 0.9 },
    [ids[2]]: { status: "accepted", quality: 0.6 },
  };
  const claim = await fake.claim(charId);
  await settle(charId, claim, (p: PhotoRow) => verdicts[p.id]);
  const list = await photos(a, charId);
  const ref = expectedReference(list);
  expect(ref).not.toBeNull();
  expect(list.filter((p) => p.isReference).map((p) => p.id)).toEqual([ref]);
  const c = await (await a.get(`/api/v1/characters/${charId}`)).json();
  expect(c.readiness.referencePhotoId).toBe(ref);
  if (claim.realWorker) return; // real verdicts: A accepted, its byte copy a duplicate, the PNG no_face

  expect(ref).toBe(ids[2]);
  expect(c.photos).toMatchObject({ accepted: 3, holdout: 1, analyzing: 0 });
  // Deleting the reference (accepted) queues a re-decision job; the next best non-holdout takes over.
  const del = await a.delete(`/api/v1/characters/${charId}/photos/${ids[2]}`);
  expect(del.status()).toBe(204);
  const after = await (await a.get(`/api/v1/characters/${charId}`)).json();
  expect(after.readiness.referencePhotoId).toBe(ids[0]);
  expect((await fake.jobsFor(charId)).filter((j) => j.status !== "done").length).toBeLessThanOrEqual(1);
  await settle(charId, await fake.claim(charId));
});

test("another user's photos are a 404", async () => {
  const charId = await newCharacter(a, "PA private");
  const { ids } = await upload(a, charId, [{ data: webp, type: "image/webp" }]);
  for (const [method, path, data] of [
    ["POST", `/api/v1/characters/${charId}/photos/analyze`, {}],
    ["POST", `/api/v1/characters/${charId}/photos/complete`, { photoIds: ids }],
    ["GET", `/api/v1/characters/${charId}/photos`, undefined],
    ["DELETE", `/api/v1/characters/${charId}/photos/${ids[0]}`, undefined],
  ] as const) {
    const res = await b.fetch(path, { method, data });
    expect(res.status(), `${method} ${path}`).toBe(404);
  }
  const mine = await photos(a, charId);
  expect(mine.map((p) => p.id)).toEqual(ids);
  await settle(charId, await fake.claim(charId));
});
