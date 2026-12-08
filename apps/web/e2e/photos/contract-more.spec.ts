/**
 * Hostile tester 1, track A, second batch: id spelling, cross-character queue cap under concurrency,
 * parallel deletes/completes/analyze on one character (A3), readiness edge cases, problem types.
 * Users are e2e-h1x-* (no real worker ever takes their jobs).
 *
 * Contract sources: docs/api/openapi.yaml (OA) and try1-planB.md (PLAN Â§n / A<n>).
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import {
  IMAGES, UUID_RE, analyze, character, complete, expectProblem, fakeEmail, generate, jobsFor, newCharacter, newUser,
  photos, requestAndPut, seedVerdicts, sql, upload, type FileIn,
} from "./contract-helpers";

const PNG: FileIn = { data: fs.readFileSync(path.join(IMAGES, "noface.png")), type: "image/png" };
const JPG: FileIn = { data: fs.readFileSync(path.join(IMAGES, "a.jpg")), type: "image/jpeg" };

const emailA = fakeEmail("c2a");
const emailP = fakeEmail("c2p");
let a: APIRequestContext;
let p: APIRequestContext;
const userIds: string[] = [];

/** Problem `type` is https://clipcart.dev/errors/<code in kebab case> (api.spec convention, OA Problem examples). */
const problemType = (code: string) => `https://clipcart.dev/errors/${code.toLowerCase().replace(/_/g, "-")}`;

async function retireJobs() {
  if (userIds.length === 0) return;
  await sql`update jobs set status = 'done', finished_at = now(), result = ${sql.json({ h1: "retired" })}
            where type = 'analyze_photos' and status in ('waiting', 'running') and payload->>'characterId' in (
              select id::text from characters where user_id in ${sql(userIds)})`;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  const opts = { baseURL, extraHTTPHeaders: { Origin: baseURL! } };
  a = await playwright.request.newContext(opts);
  p = await playwright.request.newContext(opts);
  for (const [ctx, email] of [[a, emailA], [p, emailP]] as const) {
    await newUser(ctx, email);
    userIds.push((await (await ctx.get("/api/v1/me")).json()).id);
  }
});

test.afterEach(retireJobs);

test.afterAll(async () => {
  await retireJobs();
  for (const c of [a, p]) await c?.dispose();
  await deleteTestUsers([emailA, emailP]);
});

// ------------------------------------------------------------------------ id spelling
test.describe("uuid spelling (OA: photoIds items format uuid; 404 only when a photo 'does not exist')", () => {
  test("complete: the same photo listed twice is one photo: 202, one job, payload lists it once", async () => {
    const charId = await newCharacter(a);
    const [id] = await requestAndPut(a, charId, [PNG]);
    const res = await complete(a, charId, [id, id]);
    expect(res.status(), await res.text()).toBe(202);
    const body = await res.json();
    expect(body.photos.map((x: { id: string }) => x.id)).toEqual([id]);
    const jobs = await jobsFor(charId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload.photoIds).toEqual([id]);
  });

  test("complete: the same photo in lower and upper case is not a 404", async () => {
    const charId = await newCharacter(a);
    const [id] = await requestAndPut(a, charId, [PNG]);
    const res = await complete(a, charId, [id, id.toUpperCase()]);
    expect(res.status(), await res.text()).toBe(202);
  });

  test("DELETE with the photo id in upper case deletes it (204), then 404", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    expect((await a.delete(`/api/v1/characters/${charId}/photos/${ids[0].toUpperCase()}`)).status()).toBe(204);
    expect(await photos(a, charId)).toHaveLength(0);
    await expectProblem(await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`), 404, "NOT_FOUND");
  });

  test("analyze with 20 distinct photos (maxItems) is 202 and the job lists all 20", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, Array(20).fill(PNG));
    await seedVerdicts(charId, Object.fromEntries(ids.map((id) => [id, { status: "rejected" as const, reason: "no_face" }])));
    const res = await analyze(a, charId, { photoIds: ids });
    expect(res.status(), await res.text()).toBe(202);
    const body = await res.json();
    expect(body.photos).toHaveLength(20);
    for (const x of body.photos) expect(x).toMatchObject({ status: "uploaded", rejectReason: null });
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting).toHaveLength(1);
    expect([...(waiting[0].payload.photoIds ?? [])].sort()).toEqual([...ids].sort());
  });
});

// ---------------------------------------------------------- queue cap across characters
test.describe("re-analyze queue cap (OA 429: '3 photo checks already waiting for the user's other characters')", () => {
  test("sequential: 3 characters queue, the 4th is 429 USER_QUEUE_LIMIT (problem type, Retry-After); the 1st again reuses its job", async () => {
    const chars = [];
    for (let i = 0; i < 4; i++) chars.push(await newCharacter(p));
    const jobIds: string[] = [];
    for (const c of chars.slice(0, 3)) {
      const r = await analyze(p, c);
      expect(r.status(), await r.text()).toBe(202);
      jobIds.push((await r.json()).jobId);
    }
    const fourth = await analyze(p, chars[3]);
    const body = await expectProblem(fourth, 429, "USER_QUEUE_LIMIT");
    expect((body as unknown as { type: string }).type).toBe(problemType("USER_QUEUE_LIMIT"));
    expect(Number(fourth.headers()["retry-after"])).toBeGreaterThan(0);
    expect(await jobsFor(chars[3])).toHaveLength(0);
    const again = await analyze(p, chars[0]);
    expect(again.status()).toBe(202);
    expect((await again.json()).jobId).toBe(jobIds[0]);
  });

  test("8 parallel re-analyze requests on 8 different characters cannot get past the cap (at most 3 succeed / wait)", async () => {
    const chars = [];
    for (let i = 0; i < 8; i++) chars.push(await newCharacter(p));
    const res = await Promise.all(chars.map((c) => analyze(p, c)));
    const codes = res.map((r) => r.status());
    for (const c of codes) expect([202, 429]).toContain(c);
    const [{ n }] = await sql<{ n: number }[]>`
      select count(*)::int as n from jobs where type = 'analyze_photos' and status = 'waiting'
         and payload->>'characterId' in ${sql(chars)}`;
    // Done one at a time the 4th request already sees 3 waiting checks on other characters: 429.
    const accepted = codes.filter((c) => c === 202).length;
    expect(accepted <= 3 && n <= 3, `accepted ${accepted}, waiting ${n}`).toBe(true);
  });
});

// ---------------------------------------------------------------- parallel writes (A3)
test.describe("parallel writes on one character (A3: at most one waiting analyze job per character)", () => {
  test("two accepted photos deleted in parallel: both 204, exactly one waiting re-decision job", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, JPG, JPG]);
    await seedVerdicts(charId, Object.fromEntries(ids.map((id, i) => [id, { status: "accepted" as const, quality: 0.3 + i / 10 }])));
    const [d1, d2] = await Promise.all([
      a.delete(`/api/v1/characters/${charId}/photos/${ids[1]}`),
      a.delete(`/api/v1/characters/${charId}/photos/${ids[2]}`),
    ]);
    expect([d1.status(), d2.status()]).toEqual([204, 204]);
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].payload.reason).toBe("delete");
    expect((await character(a, charId)).readiness.referencePhotoId).toBe(ids[0]);
  });

  test("the same photo deleted 5 times in parallel: one 204, four 404 NOT_FOUND problems, at most one job", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG, JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted" }, [ids[1]]: { status: "accepted" } });
    const res = await Promise.all(Array.from({ length: 5 }, () => a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`)));
    const codes = res.map((r) => r.status()).sort();
    expect(codes).toEqual([204, 404, 404, 404, 404]);
    for (const r of res) if (r.status() === 404) await expectProblem(r, 404, "NOT_FOUND");
    expect((await jobsFor(charId)).filter((j) => j.status === "waiting")).toHaveLength(1);
  });

  test("complete and re-analyze in parallel on one character share one waiting job", async () => {
    const charId = await newCharacter(a);
    const { ids: old } = await upload(a, charId, [PNG]);
    await seedVerdicts(charId, { [old[0]]: { status: "rejected", reason: "no_face" } });
    const fresh = await requestAndPut(a, charId, [PNG]);
    const [c, r] = await Promise.all([complete(a, charId, fresh), analyze(a, charId, { photoIds: old })]);
    expect(c.status(), await c.text()).toBe(202);
    expect(r.status(), await r.text()).toBe(202);
    const cj = (await c.json()).jobId;
    expect((await r.json()).jobId).toBe(cj);
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting.map((j) => j.id)).toEqual([cj]);
    expect([...(waiting[0].payload.photoIds ?? [])].sort()).toEqual([...old, ...fresh].sort());
  });

  test("deleting an accepted photo while an upload check waits reuses that job (no second waiting job)", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [JPG]);
    await seedVerdicts(charId, { [ids[0]]: { status: "accepted" } });
    const { body } = await upload(a, charId, [PNG]);
    expect((await a.delete(`/api/v1/characters/${charId}/photos/${ids[0]}`)).status()).toBe(204);
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting.map((j) => j.id)).toEqual([body.jobId]);
  });
});

// --------------------------------------------------------------------- readiness / guard
test.describe("readiness and generation guard edges (PLAN Â§4 serializeCharacters, A11)", () => {
  test("only an unfinished upload (pending_upload): state needs_photos, analyzing 0, pending 1, total 0", async () => {
    const charId = await newCharacter(a);
    await requestAndPut(a, charId, [PNG], false);
    const c = await character(a, charId);
    expect(c.photos).toMatchObject({ total: 0, analyzing: 0, pending: 1, accepted: 0, holdout: 0 });
    expect(c.readiness).toEqual({ canUseInstantId: false, canTrainLora: false, readyLoraId: null, referencePhotoId: null, state: "needs_photos" });
  });

  test("PHOTOS_STILL_ANALYZING and NOT_ENOUGH_PHOTOS carry their kebab-case problem type", async () => {
    const c1 = await newCharacter(a);
    await upload(a, c1, [PNG]);
    const busy = await generate(a, c1);
    const b1 = await expectProblem(busy, 409, "PHOTOS_STILL_ANALYZING");
    expect((b1 as unknown as { type: string }).type).toBe(problemType("PHOTOS_STILL_ANALYZING"));
    const c2 = await newCharacter(a);
    const none = await generate(a, c2);
    const b2 = await expectProblem(none, 409, "NOT_ENOUGH_PHOTOS");
    expect((b2 as unknown as { type: string }).type).toBe(problemType("NOT_ENOUGH_PHOTOS"));
  });

  test("a deleted character: analyze and complete are 404 NOT_FOUND", async () => {
    const charId = await newCharacter(a);
    const { ids } = await upload(a, charId, [PNG]);
    expect((await a.delete(`/api/v1/characters/${charId}`)).status()).toBe(204);
    await expectProblem(await analyze(a, charId), 404, "NOT_FOUND");
    await expectProblem(await complete(a, charId, ids), 404, "NOT_FOUND");
  });

  test("re-analyze response photos are camelCase Photo objects in created order with analysisError present", async () => {
    const charId = await newCharacter(a);
    const { ids: first } = await upload(a, charId, [PNG]);
    const { ids: second } = await upload(a, charId, [JPG]);
    const res = await analyze(a, charId);
    expect(res.status()).toBe(202);
    const body = await res.json();
    expect(body.jobId).toMatch(UUID_RE);
    expect(body.photos.map((x: { id: string }) => x.id)).toEqual([first[0], second[0]]);
    for (const x of body.photos) {
      for (const k of ["id", "status", "role", "rejectReason", "analysis", "analysisError", "isReference", "createdAt"]) expect(x).toHaveProperty(k);
    }
  });
});
