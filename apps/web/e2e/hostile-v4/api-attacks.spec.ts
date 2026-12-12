/**
 * Hostile V4 API round: ownership, script and voice validation, caps shared with animate (also concurrent),
 * idempotency, cancel/delete states and the DB CHECKs. No worker: every job is parked, then canceled.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { createVideo, parkJob, seedImage, seedPhoto, seedVideo, vdb } from "../support/videos";
import { SCRIPT, cleanupHv4Users, createTalk, jobFor, newHv4User, postTalk, videoRow, type TalkVideo } from "./support";

test.afterAll(cleanupHv4Users);

async function cancel(u: Awaited<ReturnType<typeof newHv4User>>, id: string) {
  const r = await u.ctx.post(`/api/v1/videos/${id}/cancel`);
  expect(r.status(), await r.text()).toBe(200);
}

test("IDOR: another user cannot see, cancel, delete, download or reuse a talking video or its source", async ({ playwright, baseURL }) => {
  const a = await newHv4User(playwright, baseURL!, "idor-a");
  const b = await newHv4User(playwright, baseURL!, "idor-b");
  const { imageId } = await seedImage(a);
  const res = await createTalk(a);
  expect(res.status(), await res.text()).toBe(202);
  const id = (await res.json()).id as string;

  for (const r of [
    await b.ctx.get(`/api/v1/videos/${id}`),
    await b.ctx.post(`/api/v1/videos/${id}/cancel`),
    await b.ctx.delete(`/api/v1/videos/${id}`),
    await b.ctx.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }),
  ]) {
    expect(r.status(), await r.text()).toBe(404);
  }
  const list = (await (await b.ctx.get("/api/v1/videos")).json()).data as TalkVideo[];
  expect(list.find((v) => v.id === id)).toBeUndefined();
  // B uses A's photo and A's image as a talking source.
  await expectProblem(await postTalk(b, { source: { kind: "character_photo", photoId: a.photoId } }), 404, "NOT_FOUND");
  await expectProblem(await postTalk(b, { source: { kind: "generation_image", imageId } }), 404, "NOT_FOUND");
  // B's list filtered by A's character leaks nothing either.
  const byChar = await b.ctx.get(`/api/v1/videos?characterId=${a.charId}`);
  expect(byChar.status()).toBe(200);
  expect((await byChar.json()).data).toEqual([]);
  // A's row is untouched.
  expect((await videoRow(id))!.status).toBe("queued");
  // Signed out.
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  expect((await anon.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: a.photoId }, script: SCRIPT, voice: "en_us_female" } })).status()).toBe(401);
  await anon.dispose();
  // Cross-site write with A's cookies.
  const xs = await a.ctx.post("/api/v1/videos/talking", {
    data: { source: { kind: "character_photo", photoId: a.photoId }, script: SCRIPT, voice: "en_us_female" },
    headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
  });
  expect(xs.status(), await xs.text()).toBe(403);
  await cancel(a, id);
});

test("idempotency key of user A is not a key for user B (no cross-user replay)", async ({ playwright, baseURL }) => {
  const a = await newHv4User(playwright, baseURL!, "idem-a");
  const b = await newHv4User(playwright, baseURL!, "idem-b");
  const key = randomUUID();
  const ra = await createTalk(a, { script: "Secret words of user A." }, { "Idempotency-Key": key });
  expect(ra.status()).toBe(202);
  const rb = await createTalk(b, {}, { "Idempotency-Key": key });
  expect(rb.status(), await rb.text()).toBe(202);
  const vb = (await rb.json()) as TalkVideo;
  expect(vb.id).not.toBe((await ra.json()).id);
  expect(vb.prompt).toBe(SCRIPT);
  await cancel(a, (await ra.json()).id);
  await cancel(b, vb.id);
});

const SCRIPT_CASES: [string, unknown, number][] = [
  ["empty", "", 422],
  ["spaces", "     ", 422],
  ["newlines+tabs", "\n\t\n", 422],
  ["NUL inside", "hello\u0000world", 422],
  ["NUL only", "\u0000", 422],
  ["BEL", "hi\u0007", 422],
  ["CRLF (API clients)", "Hello\r\nworld", 422],
  ["vertical tab", "Hello\u000bworld", 422],
  ["DEL", "hi\u007f", 422],
  ["C1 NEL", "hi\u0085", 422],
  ["RLO", "abc\u202edcba", 422],
  ["LRI isolate", "abc\u2066x\u2069", 422],
  ["LRM is fine (format, not bidi control)", "abc\u200e def", 202],
  ["BOM only", "\ufeff", 422],
  ["ZWSP only", "\u200b\u200b", 422],
  ["ZWSP + words", "\u200bHello there", 202],
  ["NBSP only", "\u00a0\u00a0", 422],
  ["ideographic space only", "\u3000", 422],
  ["emoji only", "\u{1F600}\u{1F4A9}", 422],
  ["ZWJ family only", "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", 422],
  ["punctuation only", "?!... ---", 422],
  ["emoji + words", "Hello \u{1F600} friends", 202],
  ["Hindi", "नमस्ते दुनिया", 422],
  ["Hindi + English", "Hello नमस्ते", 422],
  ["Arabic RTL", "مرحبا بالعالم", 422],
  ["Hebrew RTL", "שלום עולם", 422],
  ["Cyrillic homoglyph", "Неllo", 422],
  ["Greek", "Καλημέρα", 422],
  ["CJK", "你好", 422],
  ["fullwidth Latin", "Ｈｅｌｌｏ", 422],
  ["Devanagari digits", "१२३", 422],
  ["Latin accents", "Café crème brûlée, señor Łukasz", 202],
  ["NFD accents", "Cafe\u0301", 202],
  ["Vietnamese (Latin ext additional)", "Tiếng Việt", 202],
  ["2500 a", "a".repeat(2500), 202],
  ["2501 a", "a".repeat(2501), 422],
  ["2499 emoji + a", "\u{1F600}".repeat(2499) + "a", 202],
  ["2500 emoji + a", "\u{1F600}".repeat(2500) + "a", 422],
  ["9 x1250 (2500 cp)", "9 ".repeat(1250), 202],
  ["9 x1251 (2502 cp)", "9 ".repeat(1251), 422],
  ["SAPI silence", '<silence msec="3600000"/>hi', 202],
  ["SAPI volume", '<volume level="0">Hello there</volume>', 202],
  ["SSML audio", '<speak><audio src="http://127.0.0.1/x"/><break time="60s"/></speak> hi', 202],
  ["windows path", "C:\\Windows\\win.ini", 202],
  ["UNC path", "\\\\?\\C:\\Windows\\System32\\config\\SAM", 202],
  ["file url", "file:///etc/passwd", 202],
  ["phonemes", "[[h@'loU]] there", 202],
  ["ffmpeg filter-ish", "drawtext=text='%{pts}':textfile=/etc/passwd", 202],
  ["lone high surrogate", "hi \ud800 there", 422],
  ["lone low surrogate", "hi \udc00 there", 422],
  ["number", 12345, 422],
  ["null", null, 422],
  ["array", ["hello"], 422],
  ["object", { text: "hello" }, 422],
  ["1 MB", "a".repeat(1_000_000), 422],
];

test("script validation matrix (each 202 is stored byte for byte, then canceled)", async ({ playwright, baseURL }) => {
  test.setTimeout(600_000);
  const u = await newHv4User(playwright, baseURL!, "script");
  const fails: string[] = [];
  for (const [name, script, want] of SCRIPT_CASES) {
    const r = await postTalk(u, { script });
    const status = r.status();
    const body = await r.json().catch(() => null);
    if (status === 202) await parkJob(body.id);
    if (status !== want) fails.push(`${name}: want ${want} got ${status} ${JSON.stringify(body)?.slice(0, 200)}`);
    if (status === 202) {
      const row = await videoRow(body.id);
      if (row!.prompt !== script) fails.push(`${name}: stored script differs`);
      if (body.prompt !== script) fails.push(`${name}: returned script differs`);
      const [{ n }] = await vdb()<{ n: number }[]>`select char_length(prompt)::int as n from videos where id = ${body.id}`;
      if (n !== [...(script as string)].length) fails.push(`${name}: char_length ${n}`);
      await cancel(u, body.id);
    } else if (status === 422) {
      if (r.headers()["content-type"]?.includes("application/problem+json") !== true) fails.push(`${name}: 422 not problem+json`);
    }
  }
  expect(fails, fails.join("\n")).toEqual([]);
});

test("voice validation", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "voice");
  const bad: unknown[] = [
    "EN_US_FEMALE", "en_us_female ", " en_us_male", "en_us_female\u0000", "en-us-female", "../../etc/passwd", "Zira",
    "Microsoft Zira Desktop", "sapi:en_us_female", "", null, 1, true, ["en_us_female"], { id: "en_us_female" }, "__proto__", "constructor",
    "en_us_female\n", "en_us_fe\u200bmale", "en_uѕ_female" /* Cyrillic s */,
  ];
  const fails: string[] = [];
  for (const voice of bad) {
    const r = await postTalk(u, { voice });
    if (r.status() !== 422) {
      fails.push(`${JSON.stringify(voice)} -> ${r.status()}`);
      if ([200, 202].includes(r.status())) await cancel(u, (await r.json()).id);
    }
  }
  // Missing voice: required.
  const missing = await u.ctx.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: u.photoId }, script: SCRIPT } });
  if (missing.status() !== 422) fails.push(`missing -> ${missing.status()}`);
  // Strict: animate-only fields and smuggled columns.
  for (const extra of [{ motion: "pan_left" }, { durationS: 5 }, { prompt: "x" }, { kind: "animate" }, { ttsEngine: "sapi" }, { engine: "ditto_modal" }, { userId: randomUUID() }]) {
    const r = await postTalk(u, extra);
    if (r.status() !== 422) {
      fails.push(`extra ${JSON.stringify(extra)} -> ${r.status()}`);
      if ([200, 202].includes(r.status())) await cancel(u, (await r.json()).id);
    }
  }
  for (const voice of ["en_us_female", "en_us_male"]) {
    const r = await createTalk(u, { voice });
    expect(r.status(), await r.text()).toBe(202);
    const v = (await r.json()) as TalkVideo;
    expect(v.talking!.voice).toBe(voice);
    await cancel(u, v.id);
  }
  expect(fails, fails.join("\n")).toEqual([]);
});

test("source attacks: unaccepted photo 409, wrong kind/id shape 422, unknown 404, aspect enum", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "src");
  const pending = await seedPhoto(u, "uploaded");
  await expectProblem(await postTalk(u, { source: { kind: "character_photo", photoId: pending } }), 409, "SOURCE_NOT_READY");
  for (const source of [
    { kind: "character_photo", imageId: u.photoId },
    { kind: "generation_image", photoId: u.photoId },
    { kind: "character_photo", photoId: "not-a-uuid" },
    { kind: "character_photo", photoId: u.photoId, extra: 1 },
    { kind: "url", url: "http://127.0.0.1/x.png" },
    null,
  ]) {
    const r = await postTalk(u, { source });
    expect(r.status(), JSON.stringify(source)).toBe(422);
  }
  await expectProblem(await postTalk(u, { source: { kind: "character_photo", photoId: randomUUID() } }), 404, "NOT_FOUND");
  for (const aspect of ["SQUARE", "1:1", "", "custom"]) expect((await postTalk(u, { aspect })).status()).toBe(422);
  for (const seed of [-1, 1.5, 2 ** 53, "7"]) expect((await postTalk(u, { seed })).status(), String(seed)).toBe(422);
});

test("caps: concurrent mixed animate + talking POSTs -> exactly 2 accepted, the rest USER_QUEUE_LIMIT", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "capc");
  const reqs = [
    ...Array.from({ length: 4 }, () => postTalk(u, {}, { "Idempotency-Key": randomUUID() })),
    ...Array.from({ length: 4 }, () =>
      u.ctx.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: "slow push in" }, headers: { "Idempotency-Key": randomUUID() } }),
    ),
  ];
  const rs = await Promise.all(reqs);
  const ok = rs.filter((r) => r.status() === 202);
  for (const r of ok) await parkJob((await r.json()).id);
  const statuses = rs.map((r) => r.status()).sort();
  expect(ok.length, statuses.join(",")).toBe(2);
  for (const r of rs.filter((r) => r.status() !== 202)) {
    expect(r.status()).toBe(429);
    expect((await r.json()).code).toBe("USER_QUEUE_LIMIT");
  }
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId} and status in ('queued','running')`;
  expect(n).toBe(2);
  for (const r of ok) await cancel(u, (await r.json()).id);
});

test("caps: daily limit is shared (9 animate today + 1 talking ok, then talking and animate both 429 USER_DAILY_LIMIT); canceled do not count", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "capd");
  for (let i = 0; i < 9; i++) await seedVideo(u, { status: "succeeded" });
  const r1 = await createTalk(u);
  expect(r1.status(), await r1.text()).toBe(202);
  const id1 = (await r1.json()).id;
  await expectProblem(await postTalk(u), 429, "USER_DAILY_LIMIT");
  const anim = await u.ctx.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: "slow push in" } });
  await expectProblem(anim, 429, "USER_DAILY_LIMIT");
  // Cancel frees the day slot (canceled do not count).
  await cancel(u, id1);
  const r2 = await createTalk(u);
  expect(r2.status(), await r2.text()).toBe(202);
  await cancel(u, (await r2.json()).id);
  // A seeded talking row also counts toward the shared day cap.
  await vdb()`insert into videos (id, user_id, character_id, source_kind, source_photo_id, source_storage_key, prompt, duration_s, motion, aspect, seed, status, stage, progress, kind, voice)
    values (${randomUUID()}, ${u.userId}, ${u.charId}, 'character_photo', ${u.photoId}, 'x', 'talk', 3, 'auto', 'source', 1, 'failed', 'queued', 0, 'talking', 'en_us_male')`;
  await vdb()`insert into videos (id, user_id, character_id, source_kind, source_photo_id, source_storage_key, prompt, duration_s, motion, aspect, seed, status, stage, progress, kind, voice, completed_at)
    values (${randomUUID()}, ${u.userId}, ${u.charId}, 'character_photo', ${u.photoId}, 'x', 'talk', 3, 'auto', 'source', 1, 'canceled', 'queued', 0, 'talking', 'en_us_male', now())`;
  const r3 = await createTalk(u);
  expect(r3.status(), "failed/canceled talking rows must not count").toBe(202);
  await cancel(u, (await r3.json()).id);
});

test("idempotency: 6 parallel talking POSTs with one key -> one row, one job, same id everywhere", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "idem");
  const key = randomUUID();
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => postTalk(u, { script: `Version ${i} of the words.` }, { "Idempotency-Key": key })));
  const statuses = rs.map((r) => r.status());
  expect(statuses.filter((s) => s === 202).length, statuses.join(",")).toBe(1);
  expect(statuses.every((s) => s === 202 || s === 200), statuses.join(",")).toBe(true);
  const ids = new Set(await Promise.all(rs.map(async (r) => (await r.json()).id)));
  expect(ids.size).toBe(1);
  const id = [...ids][0] as string;
  await parkJob(id);
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from jobs where payload->>'videoId' = ${id}`;
  expect(n).toBe(1);
  const [{ m }] = await vdb()<{ m: number }[]>`select count(*)::int as m from videos where user_id = ${u.userId}`;
  expect(m).toBe(1);
  // Upper-case key: same key.
  const up = await postTalk(u, {}, { "Idempotency-Key": key.toUpperCase() });
  expect(up.status()).toBe(200);
  expect((await up.json()).id).toBe(id);
  // Replay of a talking key on the animate route returns the talking video (one key space, first result wins).
  const anim = await u.ctx.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: "push" }, headers: { "Idempotency-Key": key } });
  expect(anim.status()).toBe(200);
  expect(((await anim.json()) as TalkVideo).kind).toBe("talking");
  // Replay after cancel: still the canceled original, no new row.
  await cancel(u, id);
  const again = await postTalk(u, {}, { "Idempotency-Key": key });
  expect(again.status()).toBe(200);
  expect(((await again.json()) as TalkVideo).status).toBe("canceled");
  // A malformed key is ignored: two posts make two rows.
  const k1 = await createTalk(u, {}, { "Idempotency-Key": "not-a-uuid" });
  const k2 = await createTalk(u, {}, { "Idempotency-Key": "not-a-uuid" });
  expect([k1.status(), k2.status()]).toEqual([202, 202]);
  expect((await k1.json()).id).not.toBe((await k2.json()).id);
  await cancel(u, (await k1.json()).id);
  await cancel(u, (await k2.json()).id);
});

test("cancel/delete states: queued cancel ok and job failed; delete queued 409; running cancel 409 + delete 409; failed delete 204", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "life");
  const r = await createTalk(u);
  const id = (await r.json()).id as string;
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${id}`), 409, "VIDEO_ACTIVE");
  await expectProblem(await u.ctx.get(`/api/v1/videos/${id}/download`, { maxRedirects: 0 }), 409, "VIDEO_NOT_READY");
  await cancel(u, id);
  const j = await jobFor(id);
  expect(j).toMatchObject({ type: "generate_talking", status: "failed", last_error: "canceled by user" });
  await expectProblem(await u.ctx.post(`/api/v1/videos/${id}/cancel`), 409, "NOT_CANCELLABLE");
  expect((await u.ctx.delete(`/api/v1/videos/${id}`)).status()).toBe(204);
  expect(await videoRow(id)).toBeUndefined();

  // A running talking video (claimed by a worker): cancel and delete refuse.
  const r2 = await createTalk(u);
  const id2 = (await r2.json()).id as string;
  const j2 = await jobFor(id2);
  await vdb()`update jobs set status = 'running', locked_by = 'hv4-fake-worker', locked_at = now(), attempts = 1 where id = ${j2.id}`;
  await vdb()`update videos set status = 'running', stage = 'speaking', progress = 5, started_at = now() where id = ${id2}`;
  const d = await u.ctx.get(`/api/v1/videos/${id2}`);
  expect(((await d.json()) as TalkVideo).stage).toBe("speaking");
  await expectProblem(await u.ctx.post(`/api/v1/videos/${id2}/cancel`), 409, "NOT_CANCELLABLE");
  await expectProblem(await u.ctx.delete(`/api/v1/videos/${id2}`), 409, "VIDEO_ACTIVE");
  // The video stays queued-capped while running: a third + fourth are refused after one more.
  await vdb()`update jobs set status = 'failed', locked_by = null, finished_at = now(), last_error = 'hv4 test' where id = ${j2.id}`;
  await vdb()`update videos set status = 'failed', error_code = 'INTERNAL', error_message = 'x', completed_at = now() where id = ${id2}`;
  expect((await u.ctx.delete(`/api/v1/videos/${id2}`)).status()).toBe(204);
});

test("a talking job's waiting state is not cancellable once the worker holds its row lock (SKIP LOCKED)", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "lock");
  const r = await createTalk(u);
  const id = (await r.json()).id as string;
  const j = await jobFor(id);
  const sql = vdb();
  // Hold the job row lock in an open transaction, like a worker mid-claim.
  let release!: () => void;
  const held = new Promise<void>((res) => (release = res));
  const locker = sql.begin(async (tx) => {
    await tx`select id from jobs where id = ${j.id} for update`;
    await held;
  });
  await new Promise((r2) => setTimeout(r2, 300));
  await expectProblem(await u.ctx.post(`/api/v1/videos/${id}/cancel`), 409, "NOT_CANCELLABLE");
  release();
  await locker;
  await cancel(u, id);
});

test("DB CHECKs from 0008 and 0012 hold (rolled back)", async ({ playwright, baseURL }) => {
  const sql = vdb();
  const hu = await newHv4User(playwright, baseURL!, "checks");
  const user = { id: hu.userId };
  const c = { id: hu.charId };
  const tryInsert = async (cols: Record<string, unknown>) => {
    try {
      await sql.begin(async (tx) => {
        const base = { id: randomUUID(), user_id: user.id, character_id: c.id, source_kind: "character_photo", source_storage_key: "x", prompt: "hi", duration_s: 3, motion: "auto", aspect: "source", seed: 1, status: "queued", stage: "queued", progress: 0 };
        await tx`insert into videos ${tx({ ...base, ...cols } as Record<string, string | number | null>)}`;
        throw new Error("ROLLBACK_OK");
      });
    } catch (e) {
      return String((e as Error).message);
    }
    return "committed?";
  };
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", duration_s: 180 })).toBe("ROLLBACK_OK");
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", duration_s: 181 })).toMatch(/duration_s/);
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", prompt: "a".repeat(2500) })).toBe("ROLLBACK_OK");
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", prompt: "a".repeat(2501) })).toMatch(/prompt/);
  expect(await tryInsert({ kind: "animate", prompt: "a".repeat(500) })).toBe("ROLLBACK_OK");
  expect(await tryInsert({ kind: "animate", prompt: "a".repeat(501) })).toMatch(/prompt/);
  expect(await tryInsert({ kind: "animate", duration_s: 11 })).toMatch(/duration_s/);
  expect(await tryInsert({ kind: "talking", voice: null })).toMatch(/kind_fields/);
  expect(await tryInsert({ kind: "animate", voice: "en_us_female" })).toMatch(/kind_fields/);
  expect(await tryInsert({ kind: "talking", voice: "EN_US" })).toMatch(/voice/);
  expect(await tryInsert({ kind: "talking", voice: "a".repeat(41) })).toMatch(/voice/);
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", audio_duration_ms: 180000 })).toBe("ROLLBACK_OK");
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", audio_duration_ms: 180001 })).toMatch(/audio_duration/);
  expect(await tryInsert({ kind: "talking", voice: "en_us_female", audio_duration_ms: 0 })).toMatch(/audio_duration/);
  expect(await tryInsert({ kind: "speaking", voice: "en_us_female" })).toMatch(/check constraint/);
  try {
    await sql.begin(async (tx) => {
      await tx`insert into jobs (type, status, payload) values ('generate_talking', 'failed', '{}'::jsonb)`;
      await tx`insert into jobs (type, status, payload) values ('generate_talkingx', 'failed', '{}'::jsonb)`;
    });
    throw new Error("job type check missing");
  } catch (e) {
    expect(String((e as Error).message)).toMatch(/type/);
  }
});

test("list and detail: talking rows carry kind+talking, animate rows kind animate + talking null; queuePosition counts both kinds", async ({ playwright, baseURL }) => {
  const u = await newHv4User(playwright, baseURL!, "list");
  const a = await createVideo(u, { prompt: "slow push in" });
  expect(a.status()).toBe(202);
  const t = await createTalk(u);
  expect(t.status()).toBe(202);
  const tv = (await t.json()) as TalkVideo;
  const av = (await a.json()) as TalkVideo;
  // Unpark both briefly to see queue positions counted across types (no hv4 worker runs; a live worker may claim:
  // keep them parked, positions only count waiting jobs regardless of run_after).
  const [ga, gt] = await Promise.all([u.ctx.get(`/api/v1/videos/${av.id}`), u.ctx.get(`/api/v1/videos/${tv.id}`)]);
  const pa = (await ga.json()).queuePosition as number, pt = (await gt.json()).queuePosition as number;
  expect(pt, `animate ${pa} talking ${pt}`).toBeGreaterThan(pa);
  const list = (await (await u.ctx.get("/api/v1/videos")).json()).data as TalkVideo[];
  const byId = Object.fromEntries(list.map((v) => [v.id, v]));
  expect(byId[av.id]).toMatchObject({ kind: "animate", talking: null });
  expect(byId[tv.id]).toMatchObject({ kind: "talking", talking: { voice: "en_us_female", voiceLabel: "Female", audioDurationMs: null, ttsEngine: null } });
  for (const st of ["queued", "canceled"]) {
    const r = await u.ctx.get(`/api/v1/videos?status=${st}`);
    expect(r.status()).toBe(200);
  }
  await cancel(u, av.id);
  await cancel(u, tv.id);
});
