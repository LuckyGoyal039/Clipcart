/**
 * Plays the analyze_photos worker over SQL, so the photo-analysis flows run without a worker.
 *
 * claim(characterId) takes the character's waiting analyze job (FOR UPDATE SKIP LOCKED, the same
 * claim the worker makes) and marks its photos `analyzing`; release() then writes the outcomes the
 * test chose and marks the job done. If a real worker already took the job, the fake does nothing
 * and the test waits for the real verdict instead: the fake's outcomes match the real ones for the
 * test inputs (fixture A -> accepted, a flat image -> no_face), so a test passes either way.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { loadEnvFile } from "../../src/server/load-env";

export const FAKE_WORKER = "e2e-fake-analyzer";

export type Outcome =
  | { status: "accepted"; role?: "train" | "holdout"; quality?: number }
  | { status: "rejected"; reason: string };

export type PhotoRow = { id: string; content_type: string; size_bytes: number; created_at: Date };

export type Claim = { jobId: string | null; realWorker: boolean; photos: PhotoRow[] };

/** Default outcome: what the real analyzer says for the test files (WebP fixture A vs a flat PNG). */
export const byContentType = (p: PhotoRow): Outcome =>
  p.content_type === "image/png" ? { status: "rejected", reason: "no_face" } : { status: "accepted" };

export class FakeAnalyzer {
  private sql: postgres.Sql;

  constructor() {
    loadEnvFile();
    this.sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
  }

  /** Claims the character's waiting analyze job (waits up to `timeoutMs` for one to appear). */
  async claim(characterId: string, timeoutMs = 20_000): Promise<Claim> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const claimed = await this.sql.begin(async (tx) => {
        // Same serialization and per-character rule as the worker's claim (clipcart_local/db.py).
        await tx`select pg_advisory_xact_lock(hashtext('analyze-claim'))`;
        const [job] = await tx<{ id: string }[]>`
          select id from jobs j
           where type = 'analyze_photos' and status = 'waiting' and payload->>'characterId' = ${characterId}
             and not exists (select 1 from jobs r where r.type = 'analyze_photos' and r.status = 'running'
                              and r.payload->>'characterId' = ${characterId})
           order by created_at for update skip locked limit 1`;
        if (!job) return null;
        await tx`update jobs set status = 'running', locked_by = ${FAKE_WORKER}, locked_at = now(), attempts = attempts + 1
                 where id = ${job.id}`;
        const photos = await tx<PhotoRow[]>`
          update character_photos set status = 'analyzing'
           where character_id = ${characterId} and status in ('uploaded', 'analyzing')
          returning id, content_type, size_bytes, created_at`;
        return { jobId: job.id, realWorker: false, photos } satisfies Claim;
      });
      if (claimed) return claimed;
      // No waiting job, but a real worker has run (or is running) one for this character: it took it.
      const [real] = await this.sql<{ id: string }[]>`
        select id from jobs
         where type = 'analyze_photos' and status in ('running', 'done', 'failed')
           and payload->>'characterId' = ${characterId} and locked_by <> ${FAKE_WORKER} limit 1`;
      if (real) return { jobId: null, realWorker: true, photos: [] };
      if (Date.now() > deadline) throw new Error(`no analyze job appeared for character ${characterId}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  /** Writes the verdicts and finishes the job (no-op when a real worker owns it). */
  async release(claim: Claim, decide: (p: PhotoRow) => Outcome = byContentType): Promise<void> {
    if (claim.realWorker || !claim.jobId) return;
    await this.sql.begin(async (tx) => {
      for (const p of claim.photos) {
        const o = decide(p);
        const accepted = o.status === "accepted";
        const analysis = {
          v: "e2e",
          detScore: accepted ? 0.85 : null,
          faceShortSide: accepted ? 200 : null,
          sharpness: accepted ? 120 : null,
          qualityReject: accepted ? null : o.reason,
          consistency: accepted ? 1 : null,
        };
        await tx`
          update character_photos set
            status = ${o.status},
            reject_reason = ${accepted ? null : o.reason},
            role = ${accepted ? (o.role ?? "train") : "unassigned"},
            quality = ${accepted ? (o.quality ?? 0.5) : null},
            analysis = ${tx.json(analysis)},
            analyzed_at = now()
          where id = ${p.id} and status = 'analyzing'`;
      }
      await tx`update jobs set status = 'done', finished_at = now(), result = ${tx.json({ fake: true })}
               where id = ${claim.jobId} and locked_by = ${FAKE_WORKER}`;
    });
  }

  /** What the worker leaves after a FINAL failure: job failed, photo back to `uploaded` with analysis.error. */
  async failCheck(characterId: string, photoId: string, code: string) {
    await this.sql`update jobs set status = 'failed', last_error = ${code}, finished_at = now()
                   where type = 'analyze_photos' and status in ('waiting', 'running') and payload->>'characterId' = ${characterId}`;
    await this.sql`update character_photos set status = 'uploaded', reject_reason = null,
                   analysis = ${this.sql.json({ v: "a1", error: code })} where id = ${photoId}`;
  }

  async jobsFor(characterId: string): Promise<{ id: string; status: string }[]> {
    return this.sql<{ id: string; status: string }[]>`
      select id, status from jobs where type = 'analyze_photos' and payload->>'characterId' = ${characterId}`;
  }

  async close() {
    await this.sql.end();
  }
}

/** Waits until no photo of the open character page is waiting for or in the face check. */
export async function waitForChecks(page: Page, timeout = 30_000) {
  const list = page.getByTestId("photo-list");
  await expect(list.locator('li[data-status="uploaded"]:not(:has([data-error])), li[data-status="analyzing"]')).toHaveCount(0, {
    timeout,
  });
  await expect(page.getByTestId("readiness-state")).not.toHaveAttribute("data-state", "analyzing", { timeout });
}

/**
 * Finishes the face check of a just-created character: the fake analyzer by default, or the real
 * worker when E2E_REAL_ANALYSIS=1 (CPU analyzer: `clipcart-local-worker --types analyze_photos`).
 */
export async function settleAnalysis(page: Page, characterId: string, decide: (p: PhotoRow) => Outcome = byContentType) {
  if (process.env.E2E_REAL_ANALYSIS !== "1") {
    const fake = new FakeAnalyzer();
    try {
      await fake.release(await fake.claim(characterId), decide);
    } finally {
      await fake.close();
    }
  }
  await waitForChecks(page, process.env.E2E_REAL_ANALYSIS === "1" ? 180_000 : 30_000);
}

/** API flavour of waitForChecks: polls the character until no photo is waiting for the check. */
export async function waitForCharacterChecks(
  get: (path: string) => Promise<{ json(): Promise<unknown> }>,
  characterId: string,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const c = (await (await get(`/api/v1/characters/${characterId}`)).json()) as { photos: { analyzing: number } };
    if (c.photos.analyzing === 0) return c;
    if (Date.now() > deadline) throw new Error(`photos of ${characterId} still being checked after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

export const characterIdFromUrl = (page: Page) => {
  const m = page.url().match(/\/characters\/([0-9a-f-]{36})$/);
  if (!m) throw new Error(`not on a character page: ${page.url()}`);
  return m[1];
};

/** A 512x512 flat grey-gradient PNG (no face anywhere), written to a temp file. Returns its path. */
export function noFacePng(): string {
  const w = 512;
  const h = 512;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const v = 60 + Math.round((x / (w - 1)) * 140);
      raw[row + 1 + x * 3] = v;
      raw[row + 2 + x * 3] = v;
      raw[row + 3 + x * 3] = v;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const file = path.join(os.tmpdir(), `clipcart-e2e-noface-${process.pid}.png`);
  fs.writeFileSync(file, png);
  return file;
}
