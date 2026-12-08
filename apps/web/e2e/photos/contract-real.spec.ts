/**
 * Hostile tester 1, track A: the real CPU analyzer, one job at a time
 * (`clipcart-local-worker --types analyze_photos --once --job-id <id> --user-email-like "e2e-h1-%@..."`),
 * driven through the public API. Users are e2e-h1-* so only this tester's worker invocations touch them.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { deleteObject } from "../../src/server/storage";
import {
  IMAGES, REJECT_REASONS, analyze, arcfaceRef, character, complete, jobsFor, newCharacter, newUser, norm, photos,
  realEmail, requestAndPut, runWorker, sql, upload, type ApiPhoto, type FileIn, type JobRow,
} from "./contract-helpers";

const img = (name: string, type: string): FileIn => ({ data: fs.readFileSync(path.join(IMAGES, name)), type });
const A = img("a.jpg", "image/jpeg");
const B = img("b.jpg", "image/jpeg");

const email = realEmail("r");
let u: APIRequestContext;

test.beforeAll(async ({ playwright, baseURL }) => {
  u = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  await newUser(u, email);
});

test.afterAll(async () => {
  await u?.dispose();
  await deleteTestUsers([email]);
});

async function runJob(jobId: string): Promise<JobRow> {
  const { code, tail } = runWorker(jobId);
  expect(code, tail).toBe(0);
  const [job] = await sql<JobRow[]>`select id, status, payload, result, locked_by, last_error, created_at from jobs where id = ${jobId}`;
  return job;
}

const byId = (list: ApiPhoto[]) => Object.fromEntries(list.map((p) => [p.id, p]));

test.describe.serial("one character, every reject reason, then re-check and deletes", () => {
  let charId: string;
  let aId: string;
  let ids: Record<string, string> = {};
  let job: JobRow;
  let thumbUrl: string;

  test("upload: A first, then a hostile batch; both completes share one waiting job", async () => {
    charId = await newCharacter(u);
    const first = await upload(u, charId, [A]);
    aId = first.ids[0];
    const names: [string, string][] = [
      ["dup", "a.jpg"], ["blur", "a_blur.png"], ["double", "a_double.png"], ["tiny", "a_tiny.png"],
      ["noface", "noface.png"], ["garbage", "garbage.jpg"], ["truncated", "a_truncated.jpg"],
    ];
    const batch = names.map(([, f]) => img(f, f.endsWith(".png") ? "image/png" : "image/jpeg"));
    const second = await upload(u, charId, batch);
    ids = Object.fromEntries(names.map(([k], i) => [k, second.ids[i]]));
    expect(second.body.jobId).toBe(first.body.jobId);
    const jobs = await jobsFor(charId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("waiting");
    job = jobs[0];
  });

  test("the real analyzer finishes the job; jobs.result = {analyzed, accepted, rejected, byReason, holdout, referencePhotoId, durationMs}, no embeddings (PLAN Â§3.5)", async () => {
    job = await runJob(job.id);
    expect(job.status, job.last_error ?? "").toBe("done");
    const r = job.result!;
    for (const k of ["analyzed", "accepted", "rejected", "byReason", "holdout", "referencePhotoId", "durationMs"]) expect(r, k).toHaveProperty(k);
    expect(r.analyzed).toBe(8);
    expect(r.accepted).toBe(1);
    expect(r.rejected).toBe(7);
    expect(r.holdout).toBe(0);
    expect(r.referencePhotoId).toBe(aId);
    expect(JSON.stringify(r)).not.toMatch(/embedding/i);
    expect(JSON.stringify(r).length).toBeLessThan(2000);
  });

  test("each hostile photo gets the reason the plan's check order promises (PLAN Â§1)", async () => {
    const list = byId(await photos(u, charId));
    const want: Record<string, string[]> = {
      dup: ["duplicate"],
      blur: ["too_blurry"],
      double: ["multiple_faces"],
      tiny: ["face_too_small", "no_face"],
      noface: ["no_face"],
      garbage: ["unreadable"],
      truncated: ["unreadable"],
    };
    for (const [k, reasons] of Object.entries(want)) {
      const p = list[ids[k]];
      expect(p.status, k).toBe("rejected");
      expect(reasons, `${k}: ${p.rejectReason}`).toContain(p.rejectReason);
      expect(p).toMatchObject({ role: "unassigned", isReference: false, analysisError: null });
      expect(REJECT_REASONS).toContain(p.rejectReason);
    }
  });

  test("the accepted photo: train role, reference, facts within the A5 limits, quality 0..1, 256 px WebP thumbnail", async () => {
    const p = byId(await photos(u, charId))[aId];
    expect(p).toMatchObject({ status: "accepted", role: "train", isReference: true, rejectReason: null, width: 768, height: 768 });
    expect(p.analysis!.detScore!).toBeGreaterThanOrEqual(0.5);
    expect(p.analysis!.faceSize!).toBeGreaterThanOrEqual(64);
    expect(p.analysis!.quality!).toBeGreaterThanOrEqual(0);
    expect(p.analysis!.quality!).toBeLessThanOrEqual(1);
    thumbUrl = p.thumbnailUrl!;
    expect(new URL(thumbUrl).pathname).toMatch(new RegExp(`${aId}-thumb\\.webp$`));
    const t = await u.fetch(thumbUrl);
    expect(t.status()).toBe(200);
    const buf = await t.body();
    expect(buf.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(buf.subarray(8, 12).toString("ascii")).toBe("WEBP");
    const c = await character(u, charId);
    expect(c.readiness).toMatchObject({ canUseInstantId: true, state: "ready", referencePhotoId: aId });
    expect(c.photos).toMatchObject({ total: 8, accepted: 1, rejected: 7, analyzing: 0, holdout: 0 });
  });

  test("characters.arcface_ref is set and L2-normalized with 512 dims (PLAN Â§1.6)", async () => {
    const v = await arcfaceRef(charId);
    expect(v).not.toBeNull();
    expect(v!).toHaveLength(512);
    expect(Math.abs(norm(v!) - 1)).toBeLessThan(1e-3);
  });

  test("re-check of everything is finalize-only (no downloads: result.analyzed 0) and gives the same verdicts (A4)", async () => {
    const before = byId(await photos(u, charId));
    const res = await analyze(u, charId);
    expect(res.status()).toBe(202);
    const jobId = (await res.json()).jobId;
    const j = await runJob(jobId);
    expect(j.status, j.last_error ?? "").toBe("done");
    expect(j.result!.analyzed).toBe(0);
    const after = byId(await photos(u, charId));
    for (const id of Object.keys(before)) {
      expect([after[id].status, after[id].rejectReason, after[id].role], id).toEqual([before[id].status, before[id].rejectReason, before[id].role]);
    }
  });

  test("deleting the accepted original removes its thumbnail object; the re-decision promotes the older-gone duplicate (PLAN Â§1.2, Â§4)", async () => {
    expect((await u.delete(`/api/v1/characters/${charId}/photos/${aId}`)).status()).toBe(204);
    const gone = await u.fetch(thumbUrl);
    expect(gone.status()).not.toBe(200);
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].payload.reason).toBe("delete");
    const j = await runJob(waiting[0].id);
    expect(j.status, j.last_error ?? "").toBe("done");
    expect(j.result!.analyzed).toBe(0);
    const dup = byId(await photos(u, charId))[ids.dup];
    expect(dup).toMatchObject({ status: "accepted", isReference: true, rejectReason: null });
    expect(await arcfaceRef(charId)).not.toBeNull();
  });

  test("deleting the last accepted photo: the re-decision sets arcface_ref NULL (PLAN Â§1.6: NULL when 0 accepted)", async () => {
    expect((await u.delete(`/api/v1/characters/${charId}/photos/${ids.dup}`)).status()).toBe(204);
    const waiting = (await jobsFor(charId)).filter((j) => j.status === "waiting");
    expect(waiting).toHaveLength(1);
    const j = await runJob(waiting[0].id);
    expect(j.status, j.last_error ?? "").toBe("done");
    expect(await arcfaceRef(charId)).toBeNull();
    const c = await character(u, charId);
    expect(c.readiness).toMatchObject({ canUseInstantId: false, state: "needs_photos", referencePhotoId: null });
  });
});

test("an EXIF-rotated portrait is accepted (no false no_face) and width/height are the upright size (PLAN Â§5)", async () => {
  const charId = await newCharacter(u);
  const { ids, body } = await upload(u, charId, [img("a_exif6.jpg", "image/jpeg")]);
  const j = await runJob(body.jobId);
  expect(j.status, j.last_error ?? "").toBe("done");
  const p = (await photos(u, charId))[0];
  expect(p.id).toBe(ids[0]);
  expect(p).toMatchObject({ status: "accepted", rejectReason: null, width: 768, height: 600 });
});

test("A then B with no matching pair: the oldest wins, B is different_person (PLAN Â§1.3)", async () => {
  const charId = await newCharacter(u);
  const first = await upload(u, charId, [A]);
  const second = await upload(u, charId, [B]);
  expect(second.body.jobId).toBe(first.body.jobId);
  const j = await runJob(first.body.jobId);
  expect(j.status, j.last_error ?? "").toBe("done");
  const list = byId(await photos(u, charId));
  expect(list[first.ids[0]]).toMatchObject({ status: "accepted", isReference: true });
  expect(list[second.ids[0]]).toMatchObject({ status: "rejected", rejectReason: "different_person", role: "unassigned" });
});

test("a photo whose object vanished from storage is unreadable, not a stuck or failed job (PLAN Â§1.1, Â§3.3)", async () => {
  const charId = await newCharacter(u);
  const { ids, body } = await upload(u, charId, [A, B]);
  const [row] = await sql<{ storage_key: string }[]>`select storage_key from character_photos where id = ${ids[1]}`;
  await deleteObject(row.storage_key);
  const j = await runJob(body.jobId);
  expect(j.status, j.last_error ?? "").toBe("done");
  const list = byId(await photos(u, charId));
  expect(list[ids[1]]).toMatchObject({ status: "rejected", rejectReason: "unreadable" });
  expect(list[ids[0]]).toMatchObject({ status: "accepted" });
});

test("a photo deleted while its check waits is skipped; the job finishes and decides the rest (PLAN Â§3.3 rowcount 0, Â§5)", async () => {
  const charId = await newCharacter(u);
  const { ids, body } = await upload(u, charId, [A, img("noface.png", "image/png")]);
  expect((await u.delete(`/api/v1/characters/${charId}/photos/${ids[1]}`)).status()).toBe(204);
  const j = await runJob(body.jobId);
  expect(j.status, j.last_error ?? "").toBe("done");
  expect(j.result!.analyzed).toBe(1);
  const list = await photos(u, charId);
  expect(list.map((p) => [p.id, p.status])).toEqual([[ids[0], "accepted"]]);
});

test("re-check of one listed photo whose facts exist is only re-decided (OA /photos/analyze: no download)", async () => {
  const charId = await newCharacter(u);
  const { ids, body } = await upload(u, charId, [A, img("noface.png", "image/png")]);
  expect((await runJob(body.jobId)).status).toBe("done");
  const res = await analyze(u, charId, { photoIds: [ids[1]] });
  expect(res.status()).toBe(202);
  const j = await runJob((await res.json()).jobId);
  expect(j.status, j.last_error ?? "").toBe("done");
  expect(j.result!.analyzed).toBe(0);
  const list = byId(await photos(u, charId));
  expect(list[ids[1]]).toMatchObject({ status: "rejected", rejectReason: "no_face" });
  expect(list[ids[0]]).toMatchObject({ status: "accepted", isReference: true });
});

test("many uploads and deletes while the check waits: the merged job still checks the photos (A2/A3; PLAN Â§6 'job retried forever / stuck')", async () => {
  test.setTimeout(600_000);
  const charId = await newCharacter(u);
  const tiny: FileIn = { data: Buffer.from("not really a jpeg"), type: "image/jpeg" };
  let jobId = "";
  let live: string[] = [];
  for (let round = 0; round < 6; round++) {
    const ids = await requestAndPut(u, charId, Array(20).fill(tiny));
    const res = await complete(u, charId, ids);
    expect(res.status()).toBe(202);
    const jid = (await res.json()).jobId;
    if (jobId) expect(jid).toBe(jobId);
    jobId = jid;
    if (round < 5) {
      for (const id of ids) expect((await u.delete(`/api/v1/characters/${charId}/photos/${id}`)).status()).toBe(204);
    } else live = ids;
  }
  const [{ n }] = await sql<{ n: number }[]>`select jsonb_array_length(payload->'photoIds')::int as n from jobs where id = ${jobId}`;
  // The web keeps only live photo ids (here the last 20) and never more than 100 per job.
  expect(n).toBeLessThanOrEqual(100);
  const j = await runJob(jobId);
  expect(j.status, `${j.status}: ${j.last_error}`).toBe("done");
  const list = await photos(u, charId);
  expect(list.map((p) => p.id).sort()).toEqual([...live].sort());
  for (const p of list) expect(p).toMatchObject({ status: "rejected", rejectReason: "unreadable" });
});
