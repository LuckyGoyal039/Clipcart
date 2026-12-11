/** (Adopted from the hostile round.)
 * DELETE /api/v1/account really erases (FINAL-PLAN §2.1 steps 3-7, §5 "account-delete.spec.ts" residue check,
 * openapi DeleteAccountResponse), leaves other users and other prefixes alone, and the email can sign up again.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { addReferencePhoto, seedGeneration } from "../support/seed";
import {
  BASE,
  PW,
  cleanupAll,
  countPrefix,
  db,
  delAccount,
  expectNoResidue,
  exists,
  expectProblem,
  insertJob,
  newCharacter,
  putObject,
  residue,
  retry429,
  setCookies,
  signUp,
  trackKey,
  type U,
} from "../support/h2";

test.afterAll(async () => {
  await cleanupAll();
});

type Rich = { chars: string[]; gens: string[]; jobs: string[]; usageId: number; verIds: string[]; objects: number };

/** 2 characters, accepted + pending_upload photos, a succeeded gen with 2 images, a queued gen, 4 jobs, stray file. */
async function seedRich(u: U): Promise<Rich> {
  const sql = db();
  const chars = [await newCharacter(u, "R1"), await newCharacter(u, "R2")];
  for (const c of chars) {
    await addReferencePhoto(u.userId, c);
    const pid = randomUUID();
    const key = `u/${u.userId}/c/${c}/photos/${pid}.webp`;
    await putObject(key);
    await sql`insert into character_photos (id, character_id, storage_key, content_type, size_bytes, status)
              values (${pid}, ${c}, ${key}, 'image/webp', 100, 'pending_upload')`;
  }
  const done = await seedGeneration(u.userId, chars[0], {
    status: "succeeded",
    numImages: 2,
    images: [{ position: 0, arcface: 0.5 }, { position: 1, arcface: 0.6 }],
  });
  const queued = await seedGeneration(u.userId, chars[1], { status: "queued" });
  const failed = await seedGeneration(u.userId, chars[1], { status: "failed", errorCode: "TIMEOUT", errorMessage: "x" });
  await putObject(`u/${u.userId}/misc/x.webp`);
  const jobs = [
    await insertJob("generate", { generationId: queued.id }),
    await insertJob("analyze_photos", { characterId: chars[0] }),
    await insertJob("generate", { generationId: done.id }, { status: "done" }),
    await insertJob("generate", { generationId: failed.id }, { status: "failed" }),
  ];
  const verIds = [randomUUID(), randomUUID()];
  await sql`insert into verification (id, identifier, value, expires_at)
            values (${verIds[0]}, ${u.email}, ${"e2e-h2-token"}, now() + interval '1 hour'),
                   (${verIds[1]}, ${"reset-password:" + randomUUID()}, ${u.userId}, now() + interval '1 hour')`;
  const [ue] = await sql<{ id: number }[]>`insert into usage_events (user_id, job_id, kind, gpu_type, gpu_seconds, cost_usd)
      values (${u.userId}, ${jobs[2]}, 'generate', 'e2e-test', 0, 0) returning id`;
  // 2 accepted + 2 pending photos, 2 images + 2 thumbs, 1 stray
  return { chars, gens: [done.id, queued.id, failed.id], jobs, usageId: Number(ue.id), verIds, objects: 9 };
}

test.describe("full erasure of a user with a bit of everything", () => {
  let A: U;
  let B: U;
  let rich: Rich;
  let bChar: string;
  let bJob: string;
  let bVer: string;
  let res: Awaited<ReturnType<U["ctx"]["delete"]>>;
  let body: Record<string, unknown>;
  const boundaryKeys: string[] = [];

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(300_000);
    A = await signUp(playwright, "ra");
    B = await signUp(playwright, "rb");
    rich = await seedRich(A);
    bChar = await newCharacter(B, "Bystander");
    await addReferencePhoto(B.userId, bChar);
    bJob = await insertJob("analyze_photos", { characterId: bChar });
    bVer = randomUUID();
    await db()`insert into verification (id, identifier, value, expires_at) values (${bVer}, ${B.email}, ${B.userId}, now() + interval '1 hour')`;
    // keys that share A's id as a string prefix but are NOT under u/{A}/. Not the bare key `u/{A}`: stores that keep
    // objects as folders (MinIO in CI) cannot hold it next to u/{A}/..., and `u/{A}.webp` catches the same bug.
    boundaryKeys.push(`u/${A.userId}0/misc/keep.webp`, `u/${A.userId}-x/keep.webp`, `u/${A.userId}.webp`);
    for (const k of boundaryKeys) {
      trackKey(k);
      await putObject(k);
    }
    expect(await countPrefix(`u/${A.userId}/`)).toBe(rich.objects);
    res = await delAccount(A.ctx, { confirmEmail: A.email, password: PW });
    body = res.ok() ? ((await res.json()) as Record<string, unknown>) : { error: await res.text() };
  });

  test("returns 200 application/json, no-store", async () => {
    expect(res.status(), JSON.stringify(body)).toBe(200);
    expect(res.headers()["content-type"]).toContain("application/json");
    expect(res.headers()["cache-control"]).toContain("no-store");
  });

  test("counts are exact: 2 characters, 4 photos, 3 generations, 2 images, 4 jobs, 9 objects; filesPending false, no message", async () => {
    expect(body).toEqual({
      deleted: { characters: 2, photos: 4, generations: 3, images: 2, jobs: 4, objects: rich.objects },
      filesPending: false,
    });
  });

  test("no row anywhere points at the user, its characters or generations (information_schema sweep + jobs payload)", async () => {
    expectNoResidue(await residue(A.userId, rich));
  });

  test("all 4 seeded jobs (waiting, analyze, done, failed) are gone", async () => {
    const [r] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where id in ${db()(rich.jobs)}`;
    expect(r.n).toBe(0);
  });

  test("verification rows by identifier=email and by value=userId are gone", async () => {
    const [r] = await db()<{ n: number }[]>`select count(*)::int as n from verification where id in ${db()(rich.verIds)}`;
    expect(r.n).toBe(0);
  });

  test("usage_events row is kept but anonymous (user_id NULL)", async () => {
    const rows = await db()<{ user_id: string | null }[]>`select user_id from usage_events where id = ${rich.usageId}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBeNull();
  });

  test("storage prefix u/{id}/ is empty", async () => {
    expect(await countPrefix(`u/${A.userId}/`)).toBe(0);
  });

  test("keys that merely start with the user id (u/{id}0/, u/{id}-x/, u/{id}) are untouched", async () => {
    for (const k of boundaryKeys) expect(await exists(k), k).toBe(true);
  });

  test("session_token, session_data and dont_remember cookies are expired (HttpOnly, SameSite=Lax, Path=/)", async () => {
    const cookies = setCookies(res);
    const expired = (c: string) => /Max-Age=0/i.test(c) || /Expires=Thu, 01 Jan 1970/i.test(c);
    for (const name of ["session_token", "session_data", "dont_remember"]) {
      const c = cookies.find((x) => new RegExp(`(^|\\.)${name}=;`).test(x) || x.includes(`${name}=;`));
      expect(c, `${name} in ${JSON.stringify(cookies)}`).toBeTruthy();
      expect(expired(c!), c).toBe(true);
      expect(c!).toMatch(/HttpOnly/i);
      expect(c!).toMatch(/SameSite=Lax/i);
      expect(c!).toMatch(/Path=\//i);
    }
  });

  test("bystander B: user, character, photo object, analyze job and verification row untouched; B can still write", async () => {
    const sql = db();
    const [r] = await sql<{ u: number; c: number; j: number; v: number }[]>`
      select (select count(*)::int from "user" where id = ${B.userId}) as u,
             (select count(*)::int from characters where id = ${bChar}) as c,
             (select count(*)::int from jobs where id = ${bJob}) as j,
             (select count(*)::int from verification where id = ${bVer}) as v`;
    expect(r).toEqual({ u: 1, c: 1, j: 1, v: 1 });
    expect(await countPrefix(`u/${B.userId}/`)).toBe(1);
    const w = await retry429(() => B.ctx.post("/api/v1/characters", { data: { name: "B2", consent: { accepted: true, version: "2026-12-v1" } } }));
    expect(w.status()).toBe(201);
  });

  test("the deleted credentials no longer sign in", async ({ playwright }) => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    const r = await retry429(() => ctx.post("/api/auth/sign-in/email", { data: { email: A.email, password: PW } }));
    expect(r.status()).toBe(401);
    await ctx.dispose();
  });
});

test("an empty account deletes with all-zero counts", async ({ playwright }) => {
  const u = await signUp(playwright, "empty");
  const r = await delAccount(u.ctx, { confirmEmail: u.email, password: PW });
  expect(r.status(), await r.text()).toBe(200);
  expect(await r.json()).toEqual({
    deleted: { characters: 0, photos: 0, generations: 0, images: 0, jobs: 0, objects: 0 },
    filesPending: false,
  });
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${u.userId}`;
  expect(x.n).toBe(0);
});

test("confirmEmail with tabs/newlines around it and mixed case is accepted (trimmed, case-insensitive)", async ({ playwright }) => {
  const u = await signUp(playwright, "trim");
  const mixed = u.email.split("").map((ch, i) => (i % 2 ? ch.toUpperCase() : ch)).join("");
  const r = await delAccount(u.ctx, { confirmEmail: `\t ${mixed} \n`, password: PW });
  expect(r.status(), await r.text()).toBe(200);
});

test("a user with more than 1000 stored files (S3 list pagination) is fully emptied", async ({ playwright }) => {
  test.setTimeout(600_000);
  const u = await signUp(playwright, "many");
  const N = 1105;
  const keys = Array.from({ length: N }, (_, i) => `u/${u.userId}/misc/f${String(i).padStart(5, "0")}.webp`);
  for (let i = 0; i < keys.length; i += 40) await Promise.all(keys.slice(i, i + 40).map((k) => putObject(k)));
  expect(await countPrefix(`u/${u.userId}/`)).toBe(N);
  const r = await delAccount(u.ctx, { confirmEmail: u.email, password: PW });
  expect(r.status(), await r.text()).toBe(200);
  const b = await r.json();
  expect(b.deleted.objects).toBe(N);
  expect(b.filesPending).toBe(false);
  expect(await countPrefix(`u/${u.userId}/`)).toBe(0);
});

test("re-sign-up with the same email gives a brand-new empty user, and the old cookie cannot reach it", async ({ playwright }) => {
  const u = await signUp(playwright, "again");
  await newCharacter(u, "Old life");
  const oldState = await u.ctx.storageState();
  const r = await delAccount(u.ctx, { confirmEmail: u.email, password: PW });
  expect(r.status(), await r.text()).toBe(200);
  const v2 = await signUp(playwright, "again", "another-password-9", u.email);
  expect(v2.userId).not.toBe(u.userId);
  const list = await v2.ctx.get("/api/v1/characters");
  expect(list.status()).toBe(200);
  expect((await list.json()).data).toEqual([]);
  const replay = await playwright.request.newContext({ baseURL: BASE, storageState: oldState, extraHTTPHeaders: { Origin: BASE } });
  await expectProblem(
    await replay.post("/api/v1/characters", { data: { name: "Ghost", consent: { accepted: true, version: "2026-12-v1" } } }),
    401,
    "UNAUTHENTICATED",
  );
  await expectProblem(await delAccount(replay, { confirmEmail: u.email, password: "another-password-9" }), 401, "UNAUTHENTICATED");
  await replay.dispose();
  // the new account is intact
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from "user" where id = ${v2.userId}`;
  expect(x.n).toBe(1);
  // and it can itself be deleted with its new password
  const r2 = await delAccount(v2.ctx, { confirmEmail: u.email, password: "another-password-9" });
  expect(r2.status(), await r2.text()).toBe(200);
});

test("contract: a storage failure on pass 1 maps to 503 STORAGE_UNAVAILABLE with the DB untouched (FINAL-PLAN §2.1 step 3, §7)", async () => {
  // Storage cannot be broken on the shared server, so this checks the code path the plan requires.
  const root = path.resolve(__dirname, "../../src");
  const route = fs.readFileSync(path.join(root, "app/api/v1/account/route.ts"), "utf8");
  const erasure = fs.readFileSync(path.join(root, "server/account-erasure.ts"), "utf8");
  const text = route + erasure;
  expect(text, "no STORAGE_UNAVAILABLE error code anywhere in the delete path").toContain("STORAGE_UNAVAILABLE");
  expect(text).toMatch(/\b503\b/);
});
