/**
 * Hostile tester 1, track A (M2 photo analysis): API contract, limits, auth/ownership, problem+json,
 * idempotency, queue cap, concurrency, camelCase. No real worker takes these users' jobs (e2e-h1x-*);
 * the worker's verdicts are seeded over SQL where a test needs a finished check.
 *
 * Contract sources: docs/api/openapi.yaml (OA) and the plan try1-planB.md (PLAN Â§n / A<n>).
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { loadEnvFile } from "../../src/server/load-env";
import { presignPut } from "../../src/server/storage";
import { deleteTestUsers } from "../support/cleanup";
import {
  IMAGES, REJECT_REASONS, UUID_RE, analyze, arcfaceRef, cancelGeneration, character, complete, expectProblem,
  fakeEmail, generate, jobsFor, newCharacter, newUser, photos, requestAndPut, seedVerdicts, snakeKeys, sql,
  unitVecLiteral, upload, type FileIn,
} from "./contract-helpers";

const PNG: FileIn = { data: fs.readFileSync(path.join(IMAGES, "noface.png")), type: "image/png" };
const JPG: FileIn = { data: fs.readFileSync(path.join(IMAGES, "a.jpg")), type: "image/jpeg" };
const NIL = "00000000-0000-4000-8000-000000000000";

const emailA = fakeEmail("a");
const emailB = fakeEmail("b");
const emailQ = fakeEmail("q");
let a: APIRequestContext;
let b: APIRequestContext;
let q: APIRequestContext;
let anon: APIRequestContext;
const userIds: string[] = [];

/** Retire every waiting/running analyze job of our users so one test's jobs never count against the next. */
async function retireJobs() {
  if (userIds.length === 0) return;
  await sql`update jobs set status = 'done', finished_at = now(), result = ${sql.json({ h1: "retired" })}
            where type = 'analyze_photos' and status in ('waiting', 'running') and payload->>'characterId' in (
              select id::text from characters where user_id in ${sql(userIds)})`;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  const opts = { baseURL, extraHTTPHeaders: { Origin: baseURL! } };
  a = await playwright.request.newContext(opts);
  b = await playwright.request.newContext(opts);
  q = await playwright.request.newContext(opts);
  anon = await playwright.request.newContext(opts);
  for (const [ctx, email] of [[a, emailA], [b, emailB], [q, emailQ]] as const) {
    await newUser(ctx, email);
    userIds.push((await (await ctx.get("/api/v1/me")).json()).id);
  }
});

test.afterEach(retireJobs);

test.afterAll(async () => {
  await retireJobs();
  for (const c of [a, b, q, anon]) await c?.dispose();
  await deleteTestUsers([emailA, emailB, emailQ]);
});

// ------------------------------------------------------------------------------------ auth
test.describe("auth", () => {
  test("401 UNAUTHENTICATED problem+json on every photo route when signed out (OA responses.Unauthorized)", async () => {
    const charId = await newCharacter(a);
    for (const [method, p, data] of [
      ["POST", `/api/v1/characters/${charId}/photos/analyze`, {}],
      ["GET", `/api/v1/characters/${charId}/photos`, undefined],
      ["POST", `/api/v1/characters/${charId}/photos/complete`, { photoIds: [NIL] }],
      ["POST", `/api/v1/characters/${charId}/photos/uploads`, { files: [] }],
      ["DELETE", `/api/v1/characters/${charId}/photos/${NIL}`, undefined],
    ] as const) {
      const res = await anon.fetch(p, { method, data });
      await expectProblem(res, 401, "UNAUTHENTICATED");
    }
  });

  test("a client X-Request-Id is echoed in the header and the problem body (OA conventions)", async () => {
    const charId = await newCharacter(a);
    const res = await a.post(`/api/v1/characters/${charId}/photos/analyze`, {
      data: { photoIds: [] },
      headers: { "X-Request-Id": "h1-req-123" },
    });
    const body = await expectProblem(res, 422, "VALIDATION_FAILED");
    expect(res.headers()["x-request-id"]).toBe("h1-req-123");
    expect(body.requestId).toBe("h1-req-123");
  });
});

// ------------------------------------------------------------------------------- ownership
test.describe("ownership (OA responses.NotFound: never 403 for other users' items)", () => {
  test("another user cannot analyze, complete, list, upload to or delete my photos; nothing changes", async () => {
    const charId = await newCharacter(a);
    const { ids, body } = await upload(a, charId, [PNG]);
    for (const [method, p, data] of [
      ["POST", `/api/v1/characters/${charId}/photos/analyze`, {}],
      ["POST", `/api/v1/characters/${charId}/photos/analyze`, { photoIds: ids }],
      ["POST", `/api/v1/characters/${charId}/photos/complete`, { photoIds: ids }],
      ["GET", `/api/v1/characters/${charId}/photos`, undefined],
      ["GET", `/api/v1/characters/${charId}`, undefined],
      ["POST", `/api/v1/characters/${charId}/photos/uploads`, { files: [{ fileName: "x", contentType: "image/png", sizeBytes: 10 }] }],
      ["DELETE", `/api/v1/characters/${charId}/photos/${ids[0]}`, undefined],
    ] as const) {
      await expectProblem(await b.fetch(p, { method, data }), 404, "NOT_FOUND");
    }
    const jobs = await jobsFor(charId);
    expect(jobs.map((j) => j.id)).toEqual([body.jobId]);
    const list = await photos(a, charId);
    expect(list.map((p) => [p.id, p.status])).toEqual([[ids[0], "uploaded"]]);
  });

  test("my analyze request naming another user's photo is a 404 and leaves that photo alone", async () => {
    const mine = await newCharacter(a);
    await upload(a, mine, [PNG]);
    const theirs = await newCharacter(b);
    const { ids: theirIds } = await upload(b, theirs, [PNG]);
    await seedVerdicts(theirs, { [theirIds[0]]: { status: "rejected", reason: "no_face" } });

    await expectProblem(await analyze(a, mine, { photoIds: theirIds }), 404, "NOT_FOUND");
    const theirList = await photos(b, theirs);
    expect(theirList[0]).toMatchObject({ status: "rejected", rejectReason: "no_face" });
    expect((await jobsFor(theirs)).filter((j) => j.status === "waiting")).toHaveLength(0);
  });

  test("photo ids of my other character are a 404 on analyze, complete and delete", async () => {
    const c1 = await newCharacter(a);
    const c2 = await newCharacter(a);
    const { ids: ids2 } = await upload(a, c2, [PNG]);
    await expectProblem(await analyze(a, c1, { photoIds: ids2 }), 404, "NOT_FOUND");
    await expectProblem(await complete(a, c1, ids2), 404, "NOT_FOUND");
    await expectProblem(await a.delete(`/api/v1/characters/${c1}/photos/${ids2[0]}`), 404, "NOT_FOUND");
    expect((await photos(a, c2)).map((p) => p.id)).toEqual(ids2);
    expect(await jobsFor(c1)).toHaveLength(0);
  });

  test("malformed or unknown ids in the path are a 404 problem, never 500", async () => {
    const charId = await newCharacter(a);
    for (const [method, p] of [
      ["POST", `/api/v1/characters/not-a-uuid/photos/analyze`],
      ["POST", `/api/v1/characters/${NIL}/photos/analyze`],
      ["GET", `/api/v1/characters/${charId.toUpperCase()}x/photos`],
      ["DELETE", `/api/v1/characters/${charId}/photos/not-a-uuid`],
      ["DELETE", `/api/v1/characters/${charId}/photos/${NIL}`],
      ["POST", `/api/v1/characters/'%20or%201=1--/photos/analyze`],
    ] as const) {
      const res = await a.fetch(p, { method, data: method === "POST" ? {} : undefined });
      await expectProblem(res, 404, "NOT_FOUND");
    }
  });
});

// --------------------------------------------------------------------- analyze: validation
test.describe("POST /photos/analyze body limits (OA: photoIds minItems 1, maxItems 20, uuid)", () => {
  test("photoIds [] (min-1) is 422 VALIDATION_FAILED with errors[].path photoIds", async () => {
    const charId = await newCharacter(a);
    const body = await expectProblem(await analyze(a, charId, { photoIds: [] }), 422, "VALIDATION_FAILED");
    expect(body.errors?.map((e) => e.path)).toContain("photoIds");
    expect(await jobsFor(charId)).toHaveLength(0);
  });

  test("photoIds with exactly 20 entries (max) is accepted", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    const res = await analyze(a, charId, { photoIds: Array(20).fill(ids[0]) });
    expect(res.status(), await res.text()).toBe(202);
    expect((await res.json()).jobId).toMatch(UUID_RE);
  });

  test("photoIds with 21 entries (max+1) is 422 and changes nothing", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "rejected", reason: "no_face" } });
    const body = await expectProblem(await analyze(a, charId, { photoIds: Array(21).fill(ids[0]) }), 422, "VALIDATION_FAILED");
    expect(body.errors?.[0].path).toBe("photoIds");
    expect((await photos(a, charId))[0]).toMatchObject({ status: "rejected", rejectReason: "no_face" });
  });

  test("type confusion in photoIds is 422 (string, number item, null, object, non-uuid, nested array)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    for (const bad of [
      { photoIds: ids[0] },
      { photoIds: [1] },
      { photoIds: null },
      { photoIds: { 0: ids[0] } },
      { photoIds: ["nope"] },
      { photoIds: [[ids[0]]] },
      { photoIds: [ids[0], null] },
      { photoIds: [`${ids[0]} `] },
    ]) {
      const res = await analyze(a, charId, bad);
      await expectProblem(res, 422, "VALIDATION_FAILED");
    }
  });

  test("unknown body field is 422 naming the field", async () => {
    const charId = await newCharacter(a);
    const body = await expectProblem(await analyze(a, charId, { photoIDs: [NIL] }), 422, "VALIDATION_FAILED");
    expect(body.errors?.map((e) => e.message).join(" ")).toContain("photoIDs");
  });

  test("non-object JSON and broken JSON bodies are 422 problem+json, not 500", async () => {
    const charId = await newCharacter(a);
    for (const raw of ["{bad json", "[]", "null", "42", '"x"', "true"]) {
      const res = await a.post(`/api/v1/characters/${charId}/photos/analyze`, {
        headers: { "Content-Type": "application/json" },
        data: raw,
      });
      await expectProblem(res, 422, "VALIDATION_FAILED");
    }
  });

  test("no body and {} are both valid (OA requestBody required: false) and return 202 {jobId, photos}", async () => {
    const charId = await newCharacter(a);
    await upload(a, charId, [PNG]);
    for (const res of [await analyze(a, charId), await analyze(a, charId, {})]) {
      expect(res.status()).toBe(202);
      const body = await res.json();
      expect(body.jobId).toMatch(UUID_RE);
      expect(Array.isArray(body.photos)).toBe(true);
    }
  });

  test("an uppercase UUID of an existing photo is accepted (OA format: uuid)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    const res = await analyze(a, charId, { photoIds: [ids[0].toUpperCase()] });
    expect(res.status(), await res.text()).toBe(202);
  });

  test("the same existing photo spelled in two letter cases is not a 404 (OA NotFound: 'does not exist')", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    const res = await analyze(a, charId, { photoIds: [ids[0], ids[0].toUpperCase()] });
    expect(res.status(), await res.text()).toBe(202);
  });

  test("a photo still pending upload cannot be re-checked and stays pending_upload", async () => {
    const charId = await newCharacter(a);
    const [pending] = await requestAndPut(a, charId, [PNG], false);
    const res = await analyze(a, charId, { photoIds: [pending] });
    expect(res.status()).not.toBe(202);
    const [row] = await sql<{ status: string }[]>`select status from character_photos where id = ${pending}`;
    expect(row.status).toBe("pending_upload");
  });
});

// ----------------------------------------------------------------------- complete endpoint
test.describe("POST /photos/complete", () => {
  test("body limits: [] / 21 ids / non-uuid / missing / extra field are 422 VALIDATION_FAILED", async () => {
    const charId = await newCharacter(a);
    for (const data of [
      { photoIds: [] },
      { photoIds: Array.from({ length: 21 }, () => NIL) },
      { photoIds: ["x"] },
      {},
      { photoIds: [NIL], extra: true },
    ]) {
      await expectProblem(await a.post(`/api/v1/characters/${charId}/photos/complete`, { data }), 422, "VALIDATION_FAILED");
    }
  });

  test("completing a file that was never PUT is 422 UPLOAD_NOT_FOUND (errors.path photoIds.N) and queues nothing", async () => {
    const charId = await newCharacter(a);
    const [okId] = await requestAndPut(a, charId, [PNG]);
    const [missing] = await requestAndPut(a, charId, [PNG], false);
    const body = await expectProblem(await complete(a, charId, [okId, missing]), 422, "UPLOAD_NOT_FOUND");
    expect(body.errors).toEqual([expect.objectContaining({ path: "photoIds.1" })]);
    expect(await jobsFor(charId)).toHaveLength(0);
    expect(await photos(a, charId)).toHaveLength(0);
  });

  test("bytes that differ from the declared size are 422 UPLOAD_MISMATCH", async () => {
    const charId = await newCharacter(a);
    const res = await a.post(`/api/v1/characters/${charId}/photos/uploads`, {
      data: { files: [{ fileName: "x.png", contentType: "image/png", sizeBytes: PNG.data.length + 7 }] },
    });
    const { uploads } = await res.json();
    // The upload URL signs the declared size, so the store itself refuses other bytes (QA round 1)...
    const put = await a.fetch(uploads[0].uploadUrl, { method: "PUT", data: PNG.data, headers: uploads[0].headers });
    expect(put.status()).toBe(403);
    await expectProblem(await complete(a, charId, [uploads[0].photoId]), 422, "UPLOAD_NOT_FOUND");
    // ...and if such bytes get there anyway (written with another URL), complete still refuses them.
    const [row] = await sql<{ storage_key: string }[]>`select storage_key from character_photos where id = ${uploads[0].photoId}`;
    loadEnvFile();
    const other = await presignPut(row.storage_key, "image/png");
    expect((await fetch(other, { method: "PUT", body: new Uint8Array(PNG.data), headers: { "Content-Type": "image/png" } })).ok).toBe(true);
    await expectProblem(await complete(a, charId, [uploads[0].photoId]), 422, "UPLOAD_MISMATCH");
    expect(await jobsFor(charId)).toHaveLength(0);
  });

  test("202 {jobId, photos}: one analyze_photos job with {characterId, reason, photoIds}; photos uploaded, camelCase", async () => {
    const charId = await newCharacter(a);
    const { ids, body } = await upload(a, charId, [PNG, JPG]);
    expect(body.jobId).toMatch(UUID_RE);
    expect(body.photos.map((p) => p.id).sort()).toEqual([...ids].sort());
    for (const p of body.photos) {
      expect(p).toMatchObject({ status: "uploaded", role: "unassigned", rejectReason: null, analysis: null, isReference: false });
    }
    expect(snakeKeys(body)).toEqual([]);
    const jobs = await jobsFor(charId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: body.jobId, status: "waiting" });
    expect(jobs[0].payload).toMatchObject({ characterId: charId, reason: "upload" });
    expect([...(jobs[0].payload.photoIds ?? [])].sort()).toEqual([...ids].sort());
  });

  test("a repeated complete returns the same jobId and adds no job (OA complete description)", async () => {
    const charId = await newCharacter(a);
    const { ids, body } = await upload(a, charId, [PNG]);
    for (let i = 0; i < 3; i++) {
      const again = await complete(a, charId, ids);
      expect(again.status()).toBe(202);
      expect((await again.json()).jobId).toBe(body.jobId);
    }
    expect(await jobsFor(charId)).toHaveLength(1);
  });

  test("8 parallel completes of the same photos: all 202 with one jobId, exactly one job (A3)", async () => {
    const charId = await newCharacter(a);
    const ids = await requestAndPut(a, charId, [PNG, PNG]);
    const all = await Promise.all(Array.from({ length: 8 }, () => complete(a, charId, ids)));
    const jobIds = new Set<string>();
    for (const r of all) {
      expect(r.status(), await r.text()).toBe(202);
      jobIds.add((await r.json()).jobId);
    }
    expect(jobIds.size).toBe(1);
    expect(await jobsFor(charId)).toHaveLength(1);
  });

  test("two different batches completed in parallel share one waiting job holding both batches (A3 merge)", async () => {
    const charId = await newCharacter(a);
    const ids1 = await requestAndPut(a, charId, [PNG]);
    const ids2 = await requestAndPut(a, charId, [PNG, PNG]);
    const [r1, r2] = await Promise.all([complete(a, charId, ids1), complete(a, charId, ids2)]);
    expect(r1.status()).toBe(202);
    expect(r2.status()).toBe(202);
    expect((await r1.json()).jobId).toBe((await r2.json()).jobId);
    const jobs = await jobsFor(charId);
    expect(jobs).toHaveLength(1);
    expect([...(jobs[0].payload.photoIds ?? [])].sort()).toEqual([...ids1, ...ids2].sort());
  });

  test("a new upload while the job is already running gets a new waiting job; the running one is untouched", async () => {
    const charId = await newCharacter(a);
    const { body } = await upload(a, charId, [PNG]);
    await sql`update jobs set status = 'running', locked_by = 'h1-sim', locked_at = now() where id = ${body.jobId}`;
    const before = (await jobsFor(charId))[0].payload;
    const { ids: ids2, body: body2 } = await upload(a, charId, [PNG]);
    expect(body2.jobId).not.toBe(body.jobId);
    const jobs = await jobsFor(charId);
    expect(jobs.filter((j) => j.status === "waiting").map((j) => j.id)).toEqual([body2.jobId]);
    expect(jobs.find((j) => j.id === body.jobId)?.payload).toEqual(before);
    expect(jobs.find((j) => j.id === body2.jobId)?.payload.photoIds).toEqual(ids2);
  });

  test("repeating complete after the check finished returns the same jobId and adds no job", async () => {
    const charId = await newCharacter(a);
    const { ids, body } = await upload(a, charId, [PNG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "rejected", reason: "no_face" } });
    const again = await complete(a, charId, ids);
    expect(again.status()).toBe(202);
    expect((await again.json()).jobId).toBe(body.jobId);
    expect(await jobsFor(charId)).toHaveLength(1);
    expect((await photos(a, charId))[0].status).toBe("rejected");
  });
});

// --------------------------------------------------------------------------- queue cap (429)
test.describe("re-analyze queue guard (PLAN Â§4: 3-jobs-per-user, USER_QUEUE_LIMIT 429; OA /photos/analyze 429)", () => {
  async function charWithWaitingJob(ctx: APIRequestContext) {
    const id = await newCharacter(ctx);
    await upload(ctx, id, [PNG]);
    return id;
  }

  test("3 checks waiting on other characters: 429 USER_QUEUE_LIMIT + Retry-After; nothing reset, no job", async () => {
    for (let i = 0; i < 3; i++) await charWithWaitingJob(q);
    const target = await newCharacter(q);
    const { ids } = await upload(q, target, [PNG]);
    await seedVerdicts(target, { [ids[0]]: { status: "rejected", reason: "no_face" } });
    const res = await analyze(q, target, { photoIds: ids });
    await expectProblem(res, 429, "USER_QUEUE_LIMIT");
    expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);
    expect((await photos(q, target))[0]).toMatchObject({ status: "rejected", rejectReason: "no_face" });
    expect((await jobsFor(target)).filter((j) => j.status === "waiting")).toHaveLength(0);
  });

  test("2 checks waiting on other characters (limit-1): 202", async () => {
    for (let i = 0; i < 2; i++) await charWithWaitingJob(q);
    const target = await newCharacter(q);
    const { ids } = await upload(q, target, [PNG]);
    await seedVerdicts(target, { [ids[0]]: { status: "rejected", reason: "no_face" } });
    expect((await analyze(q, target, { photoIds: ids })).status()).toBe(202);
  });

  test("the character's own waiting job is reused and not counted: 2 others + own waiting -> 202, same job", async () => {
    for (let i = 0; i < 2; i++) await charWithWaitingJob(q);
    const target = await newCharacter(q);
    const { body } = await upload(q, target, [PNG]);
    const res = await analyze(q, target);
    expect(res.status()).toBe(202);
    expect((await res.json()).jobId).toBe(body.jobId);
  });

  test("12 parallel re-analyze requests on one character: one jobId, at most one waiting job (A3)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG, PNG]);
    await seedVerdicts(charId, Object.fromEntries(ids.map((id) => [id, { status: "rejected" as const, reason: "no_face" }])));
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => analyze(a, charId, i % 2 ? { photoIds: [ids[i % 2]] } : undefined)));
    const jobIds = new Set<string>();
    for (const r of all) {
      expect(r.status(), await r.text()).toBe(202);
      jobIds.add((await r.json()).jobId);
    }
    expect(jobIds.size).toBe(1);
    expect((await jobsFor(charId)).filter((j) => j.status === "waiting")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------- analyze semantics
test.describe("re-analyze semantics (PLAN Â§4 photos/analyze)", () => {
  test("listed photos go back to uploaded with rejectReason cleared; others untouched; payload reason reanalyze", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, PNG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted" }, [ids[1]]: { status: "rejected", reason: "no_face" } });
    const res = await analyze(a, charId, { photoIds: [ids[1]] });
    expect(res.status()).toBe(202);
    const body = await res.json();
    const by = Object.fromEntries((body.photos as { id: string }[]).map((p) => [p.id, p]));
    expect(by[ids[1]]).toMatchObject({ status: "uploaded", rejectReason: null });
    expect(by[ids[0]]).toMatchObject({ status: "accepted", isReference: true });
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].payload).toMatchObject({ characterId: charId, reason: "reanalyze", photoIds: [ids[1]] });
  });

  test("no body re-checks every photo: readiness analyzing, no reference, generation 409 PHOTOS_STILL_ANALYZING", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, PNG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted" }, [ids[1]]: { status: "rejected", reason: "no_face" } });
    expect((await character(a, charId)).readiness.state).toBe("ready");
    const res = await analyze(a, charId);
    expect(res.status()).toBe(202);
    for (const p of (await res.json()).photos) expect(p).toMatchObject({ status: "uploaded", rejectReason: null, isReference: false });
    const c = await character(a, charId);
    expect(c.photos).toMatchObject({ total: 2, analyzing: 2, accepted: 0, rejected: 0 });
    expect(c.readiness).toMatchObject({ canUseInstantId: false, state: "analyzing", referencePhotoId: null });
    const gen = await generate(a, charId);
    await expectProblem(gen, 409, "PHOTOS_STILL_ANALYZING");
  });

  test("re-analyze of a character with no photos is still a 202 with a uuid jobId and an empty list", async () => {
    const charId = await newCharacter(a);
    const res = await analyze(a, charId);
    expect(res.status()).toBe(202);
    const body = await res.json();
    expect(body.jobId).toMatch(UUID_RE); // OA: jobId { type: string, format: uuid }, required
    expect(body.photos).toEqual([]);
  });

  test("the analyze response never lists pending_upload photos", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    await requestAndPut(a, charId, [PNG], false);
    const res = await analyze(a, charId);
    expect(((await res.json()).photos as { id: string }[]).map((p) => p.id)).toEqual(ids);
  });

  test("a running check: re-analyze resets its photos and queues one new waiting job", async () => {
    const charId = await newCharacter(a);
    const { body } = await upload(a, charId, [PNG]);
    await sql`update jobs set status = 'running', locked_by = 'h1-sim', locked_at = now() where id = ${body.jobId}`;
    await sql`update character_photos set status = 'analyzing' where character_id = ${charId}`;
    const res = await analyze(a, charId);
    expect(res.status()).toBe(202);
    const out = await res.json();
    expect(out.jobId).not.toBe(body.jobId);
    expect(out.photos[0].status).toBe("uploaded");
    const jobs = await jobsFor(charId);
    expect(jobs.filter((j) => j.status === "waiting").map((j) => j.id)).toEqual([out.jobId]);
  });

  test("a photo whose check failed for good loses analysisError once it is queued again (OA Photo.analysisError; PLAN Â§4 Re-check)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    // What reset_analyzing leaves after a final failure (PLAN Â§3.6): uploaded + analysis.error.
    await retireJobs();
    await sql`update character_photos set status = 'uploaded', analysis = ${sql.json({ error: "STORAGE_ERROR" })} where id = ${ids[0]}`;
    const failed = (await photos(a, charId))[0];
    expect(failed).toMatchObject({ status: "uploaded", analysisError: "STORAGE_ERROR" });
    const res = await analyze(a, charId, { photoIds: ids });
    expect(res.status()).toBe(202);
    const p = (await res.json()).photos[0];
    expect(p.status).toBe("uploaded");
    expect(p.analysisError).toBeNull();
  });
});

// ------------------------------------------------------------------------- serialization
test.describe("Photo and Character shapes (OA schemas Photo, Character)", () => {
  test("GET /photos: required keys, snake enum, analysis object keys, camelCase at every depth", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, PNG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted", quality: 0.7 }, [ids[1]]: { status: "rejected", reason: "multiple_faces" } });
    await sql`update character_photos set face_pose = ${sql.json({ yaw: 1, pitch: 2, roll: 3 })} where id = ${ids[0]}`;
    const res = await a.get(`/api/v1/characters/${charId}/photos`);
    const body = await res.json();
    expect(snakeKeys(body)).toEqual([]);
    for (const p of body.data) {
      for (const k of ["id", "status", "role", "createdAt", "rejectReason", "thumbnailUrl", "analysis", "analysisError", "isReference", "width", "height"]) {
        expect(p, k).toHaveProperty(k);
      }
      expect(["pending_upload", "uploaded", "analyzing", "accepted", "rejected"]).toContain(p.status);
      expect(["unassigned", "train", "holdout"]).toContain(p.role);
      expect(p.rejectReason === null || REJECT_REASONS.includes(p.rejectReason)).toBe(true);
      expect(Number.isNaN(Date.parse(p.createdAt))).toBe(false);
    }
    const acc = body.data.find((p: { id: string }) => p.id === ids[0]);
    expect(Object.keys(acc.analysis).sort()).toEqual(["detScore", "faceSize", "pose", "quality", "sharpness"]);
    expect(acc.analysis.quality).toBeGreaterThanOrEqual(0);
    expect(acc.analysis.quality).toBeLessThanOrEqual(1);
    expect(acc.analysis.pose).toEqual({ yaw: 1, pitch: 2, roll: 3 });
    expect(body.data.find((p: { id: string }) => p.id === ids[1])).toMatchObject({ rejectReason: "multiple_faces", role: "unassigned", isReference: false });
  });

  test("Character: photos counts incl. holdout, readiness incl. referencePhotoId/state, camelCase, list == detail", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, JPG, PNG]);
    await requestAndPut(a, charId, [PNG], false);
    await seedVerdicts(charId, {
      [ids[0]]: { status: "accepted", quality: 0.4 },
      [ids[1]]: { status: "accepted", role: "holdout", quality: 0.9 },
      [ids[2]]: { status: "rejected", reason: "too_blurry" },
    });
    const c = await character(a, charId);
    expect(snakeKeys(c)).toEqual([]);
    expect(c.photos).toEqual({ total: 3, uploaded: 0, accepted: 2, rejected: 1, analyzing: 0, pending: 1, holdout: 1 });
    expect(c.readiness).toEqual({ canUseInstantId: true, canTrainLora: false, readyLoraId: null, referencePhotoId: ids[0], state: "ready" });
    const list = await (await a.get("/api/v1/characters?limit=50")).json();
    const fromList = list.data.find((x: { id: string }) => x.id === charId);
    expect(fromList.photos).toEqual(c.photos);
    expect(fromList.readiness).toEqual(c.readiness);
  });

  test("thumbnailUrl and coverPhotoUrl use the worker thumbnail once it exists (A9, PLAN Â§4 cover = reference)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG]);
    const thumbKey = `u/${userIds[0]}/c/${charId}/photos/${ids[0]}-thumb.webp`;
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted", thumbKey } });
    const p = (await photos(a, charId))[0];
    expect(new URL(p.thumbnailUrl!).pathname).toContain(`${ids[0]}-thumb.webp`);
    const c = await character(a, charId);
    expect(new URL(c.coverPhotoUrl).pathname).toContain(`${ids[0]}-thumb.webp`);
  });
});

// -------------------------------------------------------------------- reference rule (A7)
test.describe("reference photo (A7: accepted, not holdout, quality DESC NULLS LAST, created_at, id)", () => {
  test("NULL quality sorts last: an older NULL-quality photo loses to a newer 0.1 photo; badge, readiness and cover agree", async () => {
    const charId = await newCharacter(a);
    const { ids: [older] } = await upload(a, charId, [JPG]);
    const { ids: [newer] } = await upload(a, charId, [JPG]);
    await seedVerdicts(charId, { [older]: { status: "accepted", quality: null }, [newer]: { status: "accepted", quality: 0.1 } });
    const list = await photos(a, charId);
    expect(list.filter((p) => p.isReference).map((p) => p.id)).toEqual([newer]);
    const c = await character(a, charId);
    expect(c.readiness.referencePhotoId).toBe(newer);
    expect(new URL(c.coverPhotoUrl).pathname).toContain(newer);
  });

  test("equal quality: the oldest photo is the reference", async () => {
    const charId = await newCharacter(a);
    const { ids: [older] } = await upload(a, charId, [JPG]);
    const { ids: [newer] } = await upload(a, charId, [JPG]);
    await seedVerdicts(charId, { [older]: { status: "accepted", quality: 0.5 }, [newer]: { status: "accepted", quality: 0.5 } });
    expect((await character(a, charId)).readiness.referencePhotoId).toBe(older);
    expect((await photos(a, charId)).filter((p) => p.isReference).map((p) => p.id)).toEqual([older]);
  });

  test("only holdout photos accepted: no reference, needs_photos, generation 409 NOT_ENOUGH_PHOTOS (A11)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted", role: "holdout", quality: 0.9 } });
    const c = await character(a, charId);
    expect(c.readiness).toMatchObject({ canUseInstantId: false, referencePhotoId: null, state: "needs_photos" });
    expect((await photos(a, charId))[0].isReference).toBe(false);
    await expectProblem(await generate(a, charId), 409, "NOT_ENOUGH_PHOTOS");
  });
});

// -------------------------------------------------------------------- generation guard A11
test.describe("generation guard (A11; OA POST /generations 409)", () => {
  test("no photos at all: 409 NOT_ENOUGH_PHOTOS", async () => {
    const charId = await newCharacter(a);
    await expectProblem(await generate(a, charId), 409, "NOT_ENOUGH_PHOTOS");
  });

  test("only unfinished uploads (pending_upload): 409 NOT_ENOUGH_PHOTOS, not PHOTOS_STILL_ANALYZING", async () => {
    const charId = await newCharacter(a);
    await requestAndPut(a, charId, [PNG], false);
    await expectProblem(await generate(a, charId), 409, "NOT_ENOUGH_PHOTOS");
  });

  test("uploaded photo waiting for the check: 409 PHOTOS_STILL_ANALYZING with Retry-After", async () => {
    const charId = await newCharacter(a);
    await upload(a, charId, [JPG]);
    const res = await generate(a, charId);
    await expectProblem(res, 409, "PHOTOS_STILL_ANALYZING");
    expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);
  });

  test("one rejected + one analyzing: PHOTOS_STILL_ANALYZING; then rejected only: NOT_ENOUGH_PHOTOS; then accepted: 202", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG, JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "rejected", reason: "no_face" } });
    await sql`update character_photos set status = 'analyzing' where id = ${ids[1]}`;
    await expectProblem(await generate(a, charId), 409, "PHOTOS_STILL_ANALYZING");
    await seedVerdicts(charId, { [ids[1]]: { status: "rejected", reason: "different_person" } });
    await expectProblem(await generate(a, charId), 409, "NOT_ENOUGH_PHOTOS");
    await seedVerdicts(charId, { [ids[1]]: { status: "accepted" } });
    const ok = await generate(a, charId);
    expect(ok.status(), await ok.text()).toBe(202);
    await cancelGeneration(a, ok);
  });
});

// -------------------------------------------------------------------------------- delete
test.describe("DELETE /photos/{photoId} (PLAN Â§4, OA delete)", () => {
  test("deleting an accepted photo queues a re-decision job (reason delete); the next best becomes the reference", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted", quality: 0.9 }, [ids[1]]: { status: "accepted", quality: 0.2 } });
    expect((await character(a, charId)).readiness.referencePhotoId).toBe(ids[0]);
    const del = await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`);
    expect(del.status()).toBe(204);
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].payload).toMatchObject({ characterId: charId, reason: "delete" });
    expect((await character(a, charId)).readiness.referencePhotoId).toBe(ids[1]);
  });

  test("deleting a rejected photo queues nothing", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG, JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "rejected", reason: "no_face" }, [ids[1]]: { status: "accepted" } });
    const n = (await jobsFor(charId)).length;
    expect((await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`)).status()).toBe(204);
    expect(await jobsFor(charId)).toHaveLength(n);
  });

  test("deleting the last photo clears characters.arcface_ref in the same request (PLAN Â§4)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted" } });
    await sql`update characters set arcface_ref = ${unitVecLiteral()}::vector where id = ${charId}`;
    expect(await arcfaceRef(charId)).not.toBeNull();
    expect((await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`)).status()).toBe(204);
    expect(await arcfaceRef(charId)).toBeNull();
    const c = await character(a, charId);
    expect(c.readiness).toMatchObject({ state: "needs_photos", referencePhotoId: null });
  });

  test("deleting twice: 204 then 404 NOT_FOUND", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    expect((await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`)).status()).toBe(204);
    await expectProblem(await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`), 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------- DB contract
test("the DB refuses reject reasons outside the snake_case enum (A8 CHECK)", async () => {
  const charId = await newCharacter(a);
  const { ids } = await upload(a, charId, [PNG]);
  for (const bad of ["NO_FACE", "UNREADABLE_FILE", "blurry", ""]) {
    await expect(sql`update character_photos set reject_reason = ${bad} where id = ${ids[0]}`).rejects.toThrow(/check/i);
  }
  for (const ok of REJECT_REASONS) await sql`update character_photos set reject_reason = ${ok} where id = ${ids[0]}`;
});

// ----------------------------------------------------------------------------- races (A3)
test("enqueue racing a worker claim never leaves a new photo 'uploaded' with no job to check it (A2/A3)", async () => {
  const charId = await newCharacter(a);
  const { ids: [first], body } = await upload(a, charId, [PNG]);
  const [second] = await requestAndPut(a, charId, [PNG]);

  // A worker claims the waiting job (row locked, not yet committed) ...
  const reserved = await sql.reserve();
  try {
    await reserved`begin`;
    await reserved`update jobs set status = 'running', locked_by = 'h1-sim', locked_at = now(), attempts = attempts + 1 where id = ${body.jobId}`;
    // ... while the web completes a second upload: it sees the job still 'waiting' and reuses it.
    const pendingComplete = complete(a, charId, [second]);
    // Wait until the web's UPDATE of that job row is blocked behind our uncommitted claim.
    let blocked = false;
    for (let i = 0; i < 60 && !blocked; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const [w] = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
         where wait_event_type = 'Lock' and query ilike 'update "jobs"%' and query ilike '%run_after%'`;
      blocked = w.n > 0;
    }
    expect(blocked, "the web request never blocked on the claimed job row").toBe(true);
    // The worker marks the photos it can see and commits its claim.
    await reserved`update character_photos set status = 'analyzing' where character_id = ${charId} and status in ('uploaded', 'analyzing')`;
    await reserved`commit`;
    const res = await pendingComplete;
    expect(res.status()).toBe(202);
  } finally {
    await reserved`rollback`.catch(() => {}); // no-op after commit; frees the lock if the test failed early
    reserved.release();
  }
  // The worker finishes its job: it decided the photos it marked.
  await sql`update character_photos set status = 'rejected', reject_reason = 'no_face', analysis = ${sql.json({ v: "e2e", qualityReject: "no_face" })}
            where character_id = ${charId} and status = 'analyzing'`;
  await sql`update jobs set status = 'done', finished_at = now() where id = ${body.jobId}`;

  const [row] = await sql<{ status: string }[]>`select status from character_photos where id = ${second}`;
  const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
  expect(first).not.toBe(second);
  // Either the second photo was part of the finished check, or another check is queued for it.
  expect(row.status === "uploaded" ? waiting.length : 1, `second photo ${row.status}, waiting jobs ${waiting.length}`).toBeGreaterThan(0);
});
