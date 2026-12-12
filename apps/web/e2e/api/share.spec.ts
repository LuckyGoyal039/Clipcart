/**
 * Public share links (migration 0014): POST/DELETE /api/v1/{generations,videos}/{id}/share, the public page /s/{token}
 * (no login), its media redirects and its share-card picture. Owner only (404 for anyone else), idempotent, and a
 * link stops working at once when sharing stops or the item is deleted. The public HTML never carries the owner's
 * email, user id, character or a storage key.
 * Users are e2e-share-*@test.clipcart.local (removed by exact email). Rows are seeded: no worker runs.
 */
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { FIXTURE } from "../support/flow";
import { expectProblem } from "../support/options-api";
import { putSeedObject, seedGeneration } from "../support/seed";
import { type VidUser, cleanupVidUsers, newVidUser, seedImage, seedVideo } from "../support/videos";

test.afterAll(cleanupVidUsers);
test.describe.configure({ mode: "serial", timeout: 180_000 });

const SHARE = { prefix: "e2e-share" };
const TOKEN_URL = /\/s\/([A-Za-z0-9_-]{22,64})$/;

let anon: APIRequestContext;
test.beforeAll(async ({ playwright, baseURL }) => {
  anon = await playwright.request.newContext({ baseURL });
});
test.afterAll(async () => {
  await anon?.dispose();
});

const tokenOf = (url: string) => TOKEN_URL.exec(url)![1];

/** The public page's HTML, checked for anything that would identify the owner. */
async function expectPublicPage(u: VidUser, token: string, prompt: string): Promise<string> {
  const res = await anon.get(`/s/${token}`);
  expect(res.status()).toBe(200);
  const html = await res.text();
  expect(html).toContain("Made with ClipCart");
  expect(html).toContain(prompt);
  expect(html).toContain(`/s/${token}/og`); // og:image
  for (const secret of [u.email, u.userId, u.charId, `u/${u.userId}/`, "X-Amz-"]) expect(html).not.toContain(secret);
  expect(html).not.toContain("Video Tester"); // the account name
  return html;
}

async function expect404(token: string) {
  expect((await anon.get(`/s/${token}`)).status()).toBe(404);
  expect((await anon.get(`/s/${token}/og`)).status()).toBe(404);
  expect((await anon.get(`/s/${token}/media/image-0`, { maxRedirects: 0 })).status()).toBe(404);
  expect((await anon.get(`/s/${token}/media/video`, { maxRedirects: 0 })).status()).toBe(404);
}

test("generation: share, idempotent, public page without login, media and card, stop sharing, share again", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "gen", SHARE);
  const prompt = `a recruiter-ready portrait ${randomBytes(4).toString("hex")}`;
  const { generationId } = await seedImage(u, prompt);
  const path = `/api/v1/generations/${generationId}/share`;

  expect(((await (await u.ctx.get(`/api/v1/generations/${generationId}`)).json()) as { shareUrl: unknown }).shareUrl).toBeNull();

  const first = await u.ctx.post(path);
  expect(first.status(), await first.text()).toBe(200);
  expect(first.headers()["cache-control"]).toBe("no-store");
  const a = (await first.json()) as { shareUrl: string; sharedAt: string };
  expect(Object.keys(a).sort()).toEqual(["shareUrl", "sharedAt"]);
  expect(a.shareUrl).toMatch(TOKEN_URL);
  expect(new URL(a.shareUrl).origin).toBe(new URL(baseURL!).origin);
  const token = tokenOf(a.shareUrl);

  const again = (await (await u.ctx.post(path)).json()) as typeof a;
  expect(again).toEqual(a); // the same link, the same start time
  const read = (await (await u.ctx.get(`/api/v1/generations/${generationId}`)).json()) as { shareUrl: string };
  expect(read.shareUrl).toBe(a.shareUrl);
  const list = (await (await u.ctx.get("/api/v1/generations?limit=5")).json()) as { data: { id: string; shareUrl: string | null }[] };
  expect(list.data.find((g) => g.id === generationId)?.shareUrl).toBe(a.shareUrl);

  const html = await expectPublicPage(u, token, prompt);
  expect(html).toContain(`/s/${token}/media/image-0`);
  expect(html).not.toContain(generationId);

  const media = await anon.get(`/s/${token}/media/image-0`, { maxRedirects: 0 });
  expect(media.status()).toBe(302);
  expect(media.headers()["cache-control"]).toBe("no-store");
  expect(media.headers()["location"]).toContain("X-Amz-Signature");
  const img = await anon.get(`/s/${token}/media/image-0`); // follows the redirect to the bucket
  expect(img.status()).toBe(200);
  expect((await img.body()).length).toBeGreaterThan(100);
  for (const bad of ["image-1", "image-9", "video", "poster", "thumb"]) {
    expect((await anon.get(`/s/${token}/media/${bad}`, { maxRedirects: 0 })).status(), bad).toBe(404);
  }

  const og = await anon.get(`/s/${token}/og`);
  expect(og.status()).toBe(200);
  expect(og.headers()["content-type"]).toMatch(/^image\//);
  expect((await og.body()).equals(fs.readFileSync(FIXTURE))).toBe(true);

  const stop = await u.ctx.delete(path);
  expect(stop.status()).toBe(204);
  expect((await u.ctx.delete(path)).status()).toBe(204); // idempotent
  await expect404(token);
  expect(((await (await u.ctx.get(`/api/v1/generations/${generationId}`)).json()) as { shareUrl: unknown }).shareUrl).toBeNull();

  // Sharing again makes a NEW link; the old one stays dead.
  const b = (await (await u.ctx.post(path)).json()) as typeof a;
  expect(tokenOf(b.shareUrl)).not.toBe(token);
  await expect404(token);
  expect((await anon.get(`/s/${tokenOf(b.shareUrl)}`)).status()).toBe(200);

  // Deleting the generation kills the link.
  expect((await u.ctx.delete(`/api/v1/generations/${generationId}`)).status()).toBe(204);
  await expect404(tokenOf(b.shareUrl));
});

test("generation: the best-matching image comes first and every image of the set is reachable", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "multi", SHARE);
  const g = await seedGeneration(u.userId, u.charId, {
    numImages: 3,
    prompt: "three takes",
    images: [
      { position: 0, arcface: 0.41 },
      { position: 1, arcface: 0.72 },
      { position: 2, arcface: null, faceDetected: false },
    ],
  });
  const { shareUrl } = (await (await u.ctx.post(`/api/v1/generations/${g.id}/share`)).json()) as { shareUrl: string };
  const token = tokenOf(shareUrl);
  const html = await expectPublicPage(u, token, "three takes");
  const order = [...html.matchAll(new RegExp(`/s/${token}/media/(image-\\d)`, "g"))].map((m) => m[1]);
  expect(order[0]).toBe("image-1"); // the best match is the big one
  expect(new Set(order)).toEqual(new Set(["image-0", "image-1", "image-2"]));
  for (const n of ["image-0", "image-1", "image-2"]) expect((await anon.get(`/s/${token}/media/${n}`, { maxRedirects: 0 })).status(), n).toBe(302);
});

test("owner only: another user and signed-out callers get 404 / 401; unfinished items cannot be shared", async ({ playwright, baseURL }) => {
  const owner = await newVidUser(playwright, baseURL!, "owner", SHARE);
  const other = await newVidUser(playwright, baseURL!, "other", SHARE);
  const { generationId } = await seedImage(owner, "owner only");
  const videoId = await seedVideo(owner, { prompt: "owner only video" });
  const paths = [`/api/v1/generations/${generationId}/share`, `/api/v1/videos/${videoId}/share`];

  for (const p of paths) {
    await expectProblem(await other.ctx.post(p), 404, "NOT_FOUND");
    await expectProblem(await other.ctx.delete(p), 404, "NOT_FOUND");
    const signedOut = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
    await expectProblem(await signedOut.post(p), 401, "UNAUTHENTICATED");
    await expectProblem(await signedOut.delete(p), 401, "UNAUTHENTICATED");
    await signedOut.dispose();
  }
  await expectProblem(await owner.ctx.post("/api/v1/generations/not-a-uuid/share"), 404, "NOT_FOUND");
  await expectProblem(await owner.ctx.post(`/api/v1/videos/${generationId}/share`), 404, "NOT_FOUND"); // a generation id is no video

  // Still the owner's: nothing was shared by the attempts above.
  expect(((await (await owner.ctx.get(`/api/v1/generations/${generationId}`)).json()) as { shareUrl: unknown }).shareUrl).toBeNull();

  const queued = await seedGeneration(owner.userId, owner.charId, { status: "queued" });
  await expectProblem(await owner.ctx.post(`/api/v1/generations/${queued.id}/share`), 409, "NOT_SHAREABLE");
  const failed = await seedGeneration(owner.userId, owner.charId, { status: "failed", errorCode: "INTERNAL" });
  await expectProblem(await owner.ctx.post(`/api/v1/generations/${failed.id}/share`), 409, "NOT_SHAREABLE");
  const running = await seedVideo(owner, { status: "running" });
  await expectProblem(await owner.ctx.post(`/api/v1/videos/${running}/share`), 409, "NOT_SHAREABLE");
});

test("video: share, public page with the player and poster, card from the poster, delete the video -> 404", async ({ playwright, baseURL }) => {
  const u = await newVidUser(playwright, baseURL!, "vid", SHARE);
  const prompt = `a slow push in for the share page ${randomBytes(4).toString("hex")}`;
  const videoId = await seedVideo(u, { prompt });
  await putSeedObject(`u/${u.userId}/c/${u.charId}/vid/${videoId}/poster.webp`, fs.readFileSync(FIXTURE));
  const path = `/api/v1/videos/${videoId}/share`;

  const res = await u.ctx.post(path);
  expect(res.status(), await res.text()).toBe(200);
  const { shareUrl } = (await res.json()) as { shareUrl: string };
  expect(((await (await u.ctx.post(path)).json()) as { shareUrl: string }).shareUrl).toBe(shareUrl);
  const token = tokenOf(shareUrl);
  expect(((await (await u.ctx.get(`/api/v1/videos/${videoId}`)).json()) as { shareUrl: string }).shareUrl).toBe(shareUrl);

  const html = await expectPublicPage(u, token, prompt);
  expect(html).toContain(`/s/${token}/media/video`);
  expect(html).toContain(`/s/${token}/media/poster`);
  expect(html).not.toContain(videoId);
  for (const n of ["video", "poster"]) {
    const r = await anon.get(`/s/${token}/media/${n}`, { maxRedirects: 0 });
    expect(r.status(), n).toBe(302);
    expect(r.headers()["location"], n).toContain(n === "video" ? "video.mp4" : "poster.webp");
  }
  expect((await anon.get(`/s/${token}/media/image-0`, { maxRedirects: 0 })).status()).toBe(404);
  const og = await anon.get(`/s/${token}/og`);
  expect(og.status()).toBe(200);
  expect((await og.body()).length).toBeGreaterThan(100);

  expect((await u.ctx.delete(`/api/v1/videos/${videoId}`)).status()).toBe(204);
  await expect404(token);
});

test("unknown and malformed tokens are 404 (no login needed to find that out)", async () => {
  for (const t of [randomBytes(16).toString("base64url"), "short", "x".repeat(65), "a%20b%20c%20d%20e%20f%20g%20h%20i%20j%20k"]) {
    expect((await anon.get(`/s/${t}`)).status(), t).toBe(404);
    expect((await anon.get(`/s/${t}/og`)).status(), t).toBe(404);
  }
});
