/** (Adopted from the hostile round.)
 * Deleting while jobs are queued or running (FINAL-PLAN §2.1 step 4: "There is no busy 409. A running job loses its
 * row, and the worker's guarded write raises LostLock"; step 5: second storage pass catches a late upload; §7
 * "Delete during a running job"). No real worker is used: "running" jobs carry a fake locked_by, and waiting jobs
 * are scheduled a day ahead, so the live GPU worker can never claim them.
 */
import { expect, test } from "@playwright/test";
import { addReferencePhoto, seedGeneration } from "../support/seed";
import {
  FAKE_WORKER,
  PW,
  cleanupAll,
  countPrefix,
  db,
  delAccount,
  expectNoResidue,
  exists,
  insertJob,
  newCharacter,
  putObject,
  rawSql,
  residue,
  signUp,
  type U,
} from "../support/h2";

test.afterAll(async () => {
  await cleanupAll();
});

const ok = (u: U) => ({ confirmEmail: u.email, password: PW });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("running generate job (fake worker) + running generation: 200, job counted and gone; the worker's guarded write hits 0 rows", async ({ playwright }) => {
  const u = await signUp(playwright, "rungen");
  const c = await newCharacter(u);
  const g = await seedGeneration(u.userId, c, { status: "running", progress: 40 });
  const j = await insertJob("generate", { generationId: g.id }, { status: "running" });
  const r = await delAccount(u.ctx, ok(u));
  expect(r.status(), await r.text()).toBe(200);
  const b = await r.json();
  expect(b.deleted.jobs).toBe(1);
  expect(b.deleted.generations).toBe(1);
  // the worker's guarded progress / finish writes (locked_by = me) find nothing -> LostLock
  const fin = await db()`update jobs set status = 'done', finished_at = now() where id = ${j} and locked_by = ${FAKE_WORKER} returning id`;
  expect(fin.length).toBe(0);
  const gu = await db()`update generations set progress = 80 where id = ${g.id} returning id`;
  expect(gu.length).toBe(0);
  expectNoResidue(await residue(u.userId, { chars: [c], gens: [g.id] }));
});

test("a late image row insert by the worker after the delete is rejected by the database (no orphan image row)", async ({ playwright }) => {
  const u = await signUp(playwright, "lateimg");
  const c = await newCharacter(u);
  const g = await seedGeneration(u.userId, c, { status: "running" });
  await insertJob("generate", { generationId: g.id }, { status: "running" });
  const r = await delAccount(u.ctx, ok(u));
  expect(r.status(), await r.text()).toBe(200);
  let err: unknown = null;
  try {
    await db()`insert into generation_images (generation_id, position, seed, storage_key, thumb_key, width, height, face_detected)
               values (${g.id}, 0, 1, ${`u/${u.userId}/c/${c}/gen/${g.id}/0.webp`}, ${`u/${u.userId}/c/${c}/gen/${g.id}/0-thumb.webp`}, 768, 768, false)`;
  } catch (e) {
    err = e;
  }
  expect(err, "insert must fail with an FK violation").not.toBeNull();
  expect(String((err as { code?: string }).code)).toBe("23503");
});

test("running analyze_photos job (by characterId) is deleted with the account", async ({ playwright }) => {
  const u = await signUp(playwright, "runana");
  const c = await newCharacter(u);
  await addReferencePhoto(u.userId, c);
  const j = await insertJob("analyze_photos", { characterId: c }, { status: "running" });
  const w = await insertJob("analyze_photos", { characterId: c }); // and a waiting one
  const r = await delAccount(u.ctx, ok(u));
  expect(r.status(), await r.text()).toBe(200);
  expect((await r.json()).deleted.jobs).toBe(2);
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where id in (${j}, ${w})`;
  expect(x.n).toBe(0);
});

test("queued generation with a waiting job: deleted, nothing left for a worker to claim", async ({ playwright }) => {
  const u = await signUp(playwright, "queued");
  const c = await newCharacter(u);
  const gens: string[] = [];
  const jobs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const g = await seedGeneration(u.userId, c, { status: "queued" });
    gens.push(g.id);
    jobs.push(await insertJob("generate", { generationId: g.id }));
  }
  const r = await delAccount(u.ctx, ok(u));
  expect(r.status(), await r.text()).toBe(200);
  expect((await r.json()).deleted).toMatchObject({ generations: 3, jobs: 3 });
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where id in ${db()(jobs)}`;
  expect(x.n).toBe(0);
});

test("a worker holding the job row lock: the delete waits (no 409/5xx) and still removes the job", async ({ playwright }) => {
  const u = await signUp(playwright, "rowlock");
  const c = await newCharacter(u);
  const g = await seedGeneration(u.userId, c, { status: "running" });
  const j = await insertJob("generate", { generationId: g.id }, { status: "running" });
  const worker = rawSql();
  try {
    let pending!: Promise<Awaited<ReturnType<typeof delAccount>>>;
    let settledEarly = false;
    let early = true;
    await worker.begin(async (tx) => {
      await tx`select id from jobs where id = ${j} for update`;
      pending = delAccount(u.ctx, ok(u));
      void pending.then(() => (settledEarly = true));
      await sleep(4000);
      early = settledEarly;
      await tx`update jobs set updated_at = now() where id = ${j}`; // a heartbeat-style write, then commit
    });
    const r = await pending;
    expect(early, "the delete answered while the job row was still locked (no wait)").toBe(false);
    expect(r.status(), await r.text()).toBe(200);
    expect((await r.json()).deleted.jobs).toBe(1);
  } finally {
    await worker.end();
  }
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where id = ${j}`;
  expect(x.n).toBe(0);
});

test("a worker uploads an image while the delete waits after storage pass 1: pass 2 removes it, filesPending false", async ({ playwright }) => {
  test.setTimeout(240_000);
  const u = await signUp(playwright, "pass2");
  const c = await newCharacter(u);
  await addReferencePhoto(u.userId, c);
  const g = await seedGeneration(u.userId, c, { status: "running" });
  await insertJob("generate", { generationId: g.id }, { status: "running" });
  const lateKey = `u/${u.userId}/c/${c}/gen/${g.id}/0.webp`;
  const worker = rawSql();
  let r!: Awaited<ReturnType<typeof delAccount>>;
  let sawWait = false;
  try {
    let pending!: Promise<Awaited<ReturnType<typeof delAccount>>>;
    await worker.begin(async (tx) => {
      // the erasure transaction starts by locking the user's characters: hold that lock like the analyzer would
      await tx`select id from characters where id = ${c} for update`;
      pending = delAccount(u.ctx, ok(u));
      // wait until pass 1 is over (the photo object is gone) and the request is blocked on our lock
      for (let i = 0; i < 60; i++) {
        await sleep(500);
        if ((await countPrefix(`u/${u.userId}/`)) === 0) {
          sawWait = true;
          break;
        }
      }
      await putObject(lateKey); // the worker's late upload
      expect(await exists(lateKey)).toBe(true);
      await sleep(500);
    });
    r = await pending;
  } finally {
    await worker.end();
  }
  expect(sawWait, "storage pass 1 never finished while the DB step was blocked").toBe(true);
  expect(r.status(), await r.text()).toBe(200);
  const b = await r.json();
  expect(b.filesPending).toBe(false);
  expect(b.message).toBeUndefined();
  expect(b.deleted.objects).toBe(2); // the photo (pass 1) + the late image (pass 2)
  expect(await countPrefix(`u/${u.userId}/`)).toBe(0);
});

test("a fake worker claiming the job at the same moment as the delete: the job ends up gone either way", async ({ playwright }) => {
  const u = await signUp(playwright, "claimrace");
  const c = await newCharacter(u);
  const g = await seedGeneration(u.userId, c, { status: "queued" });
  const j = await insertJob("generate", { generationId: g.id });
  const claim = db()`update jobs set status = 'running', locked_by = ${FAKE_WORKER}, locked_at = now(), attempts = attempts + 1
                     where id = ${j} and status = 'waiting' returning id`;
  const [r] = await Promise.all([delAccount(u.ctx, ok(u)), claim]);
  expect(r.status(), await r.text()).toBe(200);
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where id = ${j}`;
  expect(x.n).toBe(0);
});

test("other users' waiting and running jobs and generations are untouched by someone else's delete", async ({ playwright }) => {
  const a = await signUp(playwright, "jobsa");
  const b = await signUp(playwright, "jobsb");
  const ca = await newCharacter(a);
  const cb = await newCharacter(b);
  const ga = await seedGeneration(a.userId, ca, { status: "queued" });
  const gb = await seedGeneration(b.userId, cb, { status: "running" });
  await insertJob("generate", { generationId: ga.id });
  const jb1 = await insertJob("generate", { generationId: gb.id }, { status: "running" });
  const jb2 = await insertJob("analyze_photos", { characterId: cb });
  const r = await delAccount(a.ctx, ok(a));
  expect(r.status(), await r.text()).toBe(200);
  const rows = await db()<{ id: string; status: string; locked_by: string | null }[]>`
    select id, status, locked_by from jobs where id in (${jb1}, ${jb2}) order by id`;
  expect(rows).toHaveLength(2);
  const byId = Object.fromEntries(rows.map((x) => [x.id, x]));
  expect(byId[jb1]).toMatchObject({ status: "running", locked_by: FAKE_WORKER });
  expect(byId[jb2]).toMatchObject({ status: "waiting" });
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from generations where id = ${gb.id} and status = 'running'`;
  expect(x.n).toBe(1);
});

test("history jobs (done/failed) of the user's generations are deleted too ('covers every status')", async ({ playwright }) => {
  const u = await signUp(playwright, "history");
  const c = await newCharacter(u);
  const g1 = await seedGeneration(u.userId, c, { status: "succeeded" });
  const g2 = await seedGeneration(u.userId, c, { status: "failed", errorCode: "TIMEOUT", errorMessage: "x" });
  const j1 = await insertJob("generate", { generationId: g1.id }, { status: "done" });
  const j2 = await insertJob("generate", { generationId: g2.id }, { status: "failed" });
  const j3 = await insertJob("analyze_photos", { characterId: c }, { status: "done" });
  const r = await delAccount(u.ctx, ok(u));
  expect(r.status(), await r.text()).toBe(200);
  expect((await r.json()).deleted.jobs).toBe(3);
  const [x] = await db()<{ n: number }[]>`select count(*)::int as n from jobs where id in (${j1}, ${j2}, ${j3})`;
  expect(x.n).toBe(0);
});
