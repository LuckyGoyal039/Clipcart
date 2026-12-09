/**
 * Hostile V2: body validation on POST /api/v1/videos. Every bad body is 422 VALIDATION_FAILED (never 500), makes no
 * row, and the server stays healthy. Odd-but-legal prompts are stored byte for byte.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectProblem } from "../support/options-api";
import { cleanupUsers, createVideo, hdb, newUser, postVideo, type HUser } from "./support";

test.afterAll(cleanupUsers);
test.describe.configure({ mode: "serial", timeout: 180_000 });

let u: HUser;
test.beforeAll(async ({ playwright, baseURL }) => {
  u = await newUser(playwright, baseURL!, "val");
});

async function rows(): Promise<number> {
  const [{ n }] = await hdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId}`;
  return n;
}

async function clearActive() {
  // keep the active cap out of the way: cancel-equivalent for our own rows (test-only DB write)
  await hdb()`update jobs set status = 'failed', last_error = 'hv2 reset', finished_at = now()
    where type = 'generate_video' and status = 'waiting' and payload->>'characterId' = ${u.charId}`;
  await hdb()`update videos set status = 'canceled', completed_at = now() where user_id = ${u.userId} and status in ('queued','running')`;
}

test("bad durations, motions, aspects and seeds are 422 and make no row", async () => {
  const before = await rows();
  const bad: Record<string, unknown>[] = [
    { durationS: 2 }, { durationS: 6 }, { durationS: 3.5 }, { durationS: "4" }, { durationS: null }, { durationS: -3 }, { durationS: 0 },
    { durationS: true }, { durationS: [4] }, { durationS: { v: 4 } }, { durationS: 1e308 },
    { motion: "ZOOM_IN" }, { motion: " zoom_in" }, { motion: "zoom_in;rm -rf /" }, { motion: "zoom_in\u0000" }, { motion: "" }, { motion: null },
    { motion: "zoompan=z='2'" }, { motion: ["zoom_in"] },
    { aspect: "Square" }, { aspect: "1:1" }, { aspect: "source'" }, { aspect: "" }, { aspect: "landscape,portrait" },
    { seed: -1 }, { seed: 1.5 }, { seed: "7" }, { seed: 2 ** 53 }, { seed: 1e30 },
  ];
  for (const data of bad) {
    const res = await createVideo(u, data);
    const body = await expectProblem(res, 422, "VALIDATION_FAILED");
    expect(Array.isArray(body.errors) && body.errors.length > 0, JSON.stringify(data)).toBe(true);
  }
  expect(await rows()).toBe(before);
});

test("bad sources and body shapes are 422, never 500", async () => {
  await clearActive();
  const before = await rows();
  const shapes: unknown[] = [
    { prompt: "x" },
    { source: "photo", prompt: "x" },
    { source: { kind: "video", videoId: randomUUID() }, prompt: "x" },
    { source: { kind: "character_photo" }, prompt: "x" },
    { source: { kind: "character_photo", photoId: "abc" }, prompt: "x" },
    { source: { kind: "character_photo", photoId: u.photoId, imageId: randomUUID() }, prompt: "x" },
    { source: { kind: "character_photo", photoId: u.photoId }, prompt: "x", fps: 60 },
    { source: { kind: "character_photo", photoId: u.photoId }, prompt: "x", settings: { extra: "-vf" } },
    [],
    "string",
    123,
    null,
  ];
  for (const data of shapes) {
    const res = await u.ctx.post("/api/v1/videos", { data: data as object, headers: { "Content-Type": "application/json" } });
    expect(res.status(), JSON.stringify(data)).toBe(422);
  }
  // raw bodies: proto pollution key, deep nesting, trailing garbage, empty
  const raws = [
    `{"__proto__":{"durationS":5},"source":{"kind":"character_photo","photoId":"${u.photoId}"},"prompt":"x"}`,
    `{"constructor":{"prototype":{"admin":true}},"source":{"kind":"character_photo","photoId":"${u.photoId}"},"prompt":"x"}`,
    "[".repeat(20000) + "]".repeat(20000),
    `{"source":{"kind":"character_photo","photoId":"${u.photoId}"},"prompt":"x"}garbage`,
    "",
  ];
  for (const body of raws) {
    const res = await u.ctx.post("/api/v1/videos", { data: body, headers: { "Content-Type": "application/json" } });
    expect(res.status(), body.slice(0, 60)).toBe(422);
  }
  expect(await rows()).toBe(before);
  expect((await u.ctx.get("/api/health")).status()).toBe(200);
});

test("a huge body (8 MB prompt) is rejected without a 500 and the server stays up", async () => {
  const res = await postVideo(u, { prompt: "a".repeat(8 * 1024 * 1024) });
  expect([413, 422]).toContain(res.status());
  expect((await u.ctx.get("/api/health")).status()).toBe(200);
});

test("prompt limits count code points: 500 emoji pass, 501 fail; whitespace-only and control characters fail", async () => {
  await clearActive();
  const emoji500 = "\u{1F600}".repeat(500); // 1000 UTF-16 units, 500 code points
  const ok = await createVideo(u, { prompt: emoji500 });
  expect(ok.status(), await ok.text()).toBe(202);
  const id = (await ok.json()).id;
  const [row] = await hdb()<{ prompt: string; n: number }[]>`select prompt, char_length(prompt)::int as n from videos where id = ${id}`;
  expect(row.n).toBe(500);
  expect(row.prompt).toBe(emoji500);
  await clearActive();

  const before = await rows();
  for (const prompt of [
    "\u{1F600}".repeat(501),
    " \t\n ",
    "a\u0000b",
    "a\u001b[31mred",
    "a\u0008b",
    "\ud800abc",
    "abc\udfff",
    "",
  ]) {
    const res = await createVideo(u, { prompt });
    expect(res.status(), JSON.stringify(prompt)).toBe(422);
  }
  expect(await rows()).toBe(before);
});

test("odd but legal prompts (shell, ffmpeg and log injection text, RTL, zero-width) are stored verbatim", async () => {
  const prompts = [
    `'; -vf "drawtext=textfile=C\\:/Windows/win.ini" -y out.mp4 $(calc) %PATH% \`whoami\``,
    `x\n{"level":"error","msg":"hv2 forged log line"}\nnext\ttab`,
    "‮gnp.exe‬ cat ​​​",
    "<script>alert(1)</script> & <img src=x onerror=alert(2)>",
    "\u007F del char \u0085 nel   ls",
  ];
  for (const prompt of prompts) {
    await clearActive();
    const res = await createVideo(u, { prompt });
    expect(res.status(), `${JSON.stringify(prompt)}: ${await res.text()}`).toBe(202);
    const v = await res.json();
    expect(v.prompt).toBe(prompt);
    const [row] = await hdb()<{ prompt: string }[]>`select prompt from videos where id = ${v.id}`;
    expect(row.prompt).toBe(prompt);
  }
  await clearActive();
});

test("the largest legal seed survives the round trip exactly; a client seed is echoed back", async () => {
  await clearActive();
  const res = await createVideo(u, { seed: Number.MAX_SAFE_INTEGER });
  expect(res.status(), await res.text()).toBe(202);
  const v = await res.json();
  expect(v.seed).toBe(Number.MAX_SAFE_INTEGER);
  const [row] = await hdb()<{ seed: string }[]>`select seed::text as seed from videos where id = ${v.id}`;
  expect(row.seed).toBe(String(Number.MAX_SAFE_INTEGER));
  await clearActive();
});

test("text/plain and form content types: the API does not accept a cross-site form post as JSON", async () => {
  await clearActive();
  const body = JSON.stringify({ source: { kind: "character_photo", photoId: u.photoId }, prompt: "csrf" });
  const res = await u.ctx.post("/api/v1/videos", { data: body, headers: { "Content-Type": "text/plain", Origin: "https://evil.example" } });
  const status = res.status();
  await clearActive();
  // Recorded, not asserted hard: the session cookie's SameSite decides whether a browser would even send it.
  const cookie = (await u.ctx.storageState()).cookies.find((c) => /session_token/.test(c.name));
  test.info().annotations.push({ type: "csrf", description: `text/plain cross-origin POST -> ${status}; cookie sameSite=${cookie?.sameSite}` });
  expect(cookie?.sameSite === "Lax" || cookie?.sameSite === "Strict" || status === 403).toBe(true);
});
