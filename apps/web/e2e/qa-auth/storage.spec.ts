/** (Adopted from hostile QA round 1.)
 * Presigned URL scope: one key under the caller's own prefix, 10-minute PUTs, 1-hour GETs, and the store itself
 * refuses a body whose type or size differs from what was declared (signed Content-Type and Content-Length).
 */
import { expect, test } from "@playwright/test";
import { cleanupAll, exists, expectProblem, newCharacter, seedOwned, signUp, type U } from "./qa1";

let a: U;
let charId: string;

test.beforeAll(async ({ playwright }) => {
  a = await signUp(playwright, "storage");
  charId = await newCharacter(a, "Storage");
});

test.afterAll(async () => {
  await a?.ctx.dispose();
  await cleanupAll();
});

type Ticket = { photoId: string; uploadUrl: string; method: string; headers: Record<string, string>; expiresAt: string };

async function ticket(contentType: string, sizeBytes: number): Promise<Ticket> {
  const res = await a.ctx.post(`/api/v1/characters/${charId}/photos/uploads`, {
    data: { files: [{ fileName: "../../../etc/passwd", contentType, sizeBytes }] },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).uploads[0];
}

const put = (url: string, size: number, type: string) =>
  fetch(url, { method: "PUT", body: new Uint8Array(size).fill(7), headers: { "Content-Type": type } });

test("upload URL: one key under u/{me}/c/{character}/photos/{photoId}.{ext}, 10 minutes, type and size signed", async () => {
  const t = await ticket("image/png", 1234);
  const url = new URL(t.uploadUrl);
  expect(decodeURIComponent(url.pathname)).toMatch(new RegExp(`/u/${a.userId}/c/${charId}/photos/${t.photoId}\\.png$`));
  expect(url.pathname).not.toContain("passwd");
  expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
  const signed = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
  expect(signed).toEqual(expect.arrayContaining(["host", "content-type", "content-length"]));
  expect(t.method).toBe("PUT");
  expect(t.headers).toEqual({ "Content-Type": "image/png" });
  const ttl = Date.parse(t.expiresAt) - Date.now();
  expect(ttl).toBeGreaterThan(9 * 60_000);
  expect(ttl).toBeLessThanOrEqual(10 * 60_000 + 5_000);
});

test("the store refuses another content type, a bigger or a smaller body; the declared one works", async () => {
  const t = await ticket("image/jpeg", 100);
  const key = `u/${a.userId}/c/${charId}/photos/${t.photoId}.jpg`;
  expect((await put(t.uploadUrl, 100, "text/html")).status).toBe(403);
  expect((await put(t.uploadUrl, 6_000_000, "image/jpeg")).status).toBe(403);
  expect((await put(t.uploadUrl, 99, "image/jpeg")).status).toBe(403);
  expect(await exists(key)).toBe(false);
  expect((await put(t.uploadUrl, 100, "image/jpeg")).status).toBe(200);
  expect(await exists(key)).toBe(true);
});

test("an upload URL cannot be bent to another key or used to read", async () => {
  const t = await ticket("image/webp", 100);
  const other = t.uploadUrl.replace(/photos\/[0-9a-f-]+\.webp/, "photos/00000000-0000-4000-8000-000000000000.webp");
  expect(other).not.toBe(t.uploadUrl);
  expect((await put(other, 100, "image/webp")).status).toBe(403);
  const otherUser = t.uploadUrl.replace(`/u/${a.userId}/`, "/u/someone-else/");
  expect((await put(otherUser, 100, "image/webp")).status).toBe(403);
  expect((await fetch(t.uploadUrl)).status).toBe(403);
});

test("a type or size that is not allowed never gets an upload URL", async () => {
  for (const f of [
    { fileName: "a.svg", contentType: "image/svg+xml", sizeBytes: 100 },
    { fileName: "a.html", contentType: "text/html", sizeBytes: 100 },
    { fileName: "a.jpg", contentType: "image/jpeg", sizeBytes: 5_242_881 },
    { fileName: "a.jpg", contentType: "image/jpeg", sizeBytes: 0 },
  ]) {
    await expectProblem(await a.ctx.post(`/api/v1/characters/${charId}/photos/uploads`, { data: { files: [f] } }), 422, "VALIDATION_FAILED");
  }
});

test("view URLs are 1-hour GETs of the caller's own keys only", async () => {
  const o = await seedOwned(a);
  const gen = await (await a.ctx.get(`/api/v1/generations/${o.doneGen}`)).json();
  const photos = await (await a.ctx.get(`/api/v1/characters/${o.charId}/photos`)).json();
  const urls: string[] = [
    ...gen.images.flatMap((i: Record<string, unknown>) => Object.values(i).filter((v): v is string => typeof v === "string" && v.startsWith("http"))),
    ...photos.data.map((p: { thumbnailUrl: string }) => p.thumbnailUrl),
  ];
  expect(urls.length).toBeGreaterThanOrEqual(2);
  for (const raw of urls) {
    const u = new URL(raw);
    expect(decodeURIComponent(u.pathname)).toContain(`/u/${a.userId}/c/${o.charId}/`);
    expect(u.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect((await fetch(raw, { method: "PUT", body: "x" })).status).toBe(403);
  }
});
