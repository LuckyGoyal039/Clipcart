/**
 * Plain text-to-image: POST /api/v1/generations without a characterId (openapi CreateGenerationRequest.characterId,
 * Generation.characterId nullable). The generation is prompt_only, has no character and no face score; a face
 * method without a character is 422 at faceMethod. No worker runs in CI, so a finished one is seeded (seed.ts,
 * keys under u/{userId}/gen/ as the worker writes them).
 */
import { expect, test } from "@playwright/test";
import { countPrefix } from "../../src/server/storage";
import { PROMPT, QUICK, cancel, cleanupUsers, db, expect422, expectProblem, newUser, type User } from "../support/options-api";
import { seedGeneration } from "../support/seed";

let u: User;

test.beforeAll(async ({ playwright, baseURL }) => {
  u = await newUser(playwright, baseURL!, "nochar");
});
test.afterAll(cleanupUsers);

/** POST with no characterId at all (the shared `gen` helper always sends one). */
const post = (data: Record<string, unknown> = {}) =>
  u.ctx.post("/api/v1/generations", { data: { prompt: PROMPT, settings: QUICK, ...data } });

test("no characterId: 202, prompt_only, characterId null, no characterName; GET and the list agree", async () => {
  const res = await post();
  expect(res.status(), await res.text()).toBe(202);
  const g = await res.json();
  try {
    expect(res.headers()["location"]).toBe(`/api/v1/generations/${g.id}`);
    expect(g).toMatchObject({ characterId: null, faceMethod: "prompt_only", status: "queued", images: [], error: null });
    expect(g).not.toHaveProperty("characterName");
    const [row] = await db()<{ character_id: string | null; face_method: string }[]>`
      select character_id, face_method from generations where id = ${g.id}`;
    expect(row).toEqual({ character_id: null, face_method: "prompt_only" });
    // and its job, so a worker picks it up like any other generation
    const [job] = await db()<{ type: string; status: string }[]>`
      select type, status from jobs where payload->>'generationId' = ${g.id}`;
    expect(job).toEqual({ type: "generate", status: "waiting" });

    const got = await u.ctx.get(`/api/v1/generations/${g.id}`);
    expect(got.status()).toBe(200);
    expect(await got.json()).toMatchObject({ id: g.id, characterId: null, faceMethod: "prompt_only" });

    const list = await (await u.ctx.get("/api/v1/generations?limit=50")).json();
    expect(list.data.find((x: { id: string }) => x.id === g.id)).toMatchObject({ characterId: null });
    // filtering by a character never returns it
    const byChar = await (await u.ctx.get(`/api/v1/generations?characterId=${u.charId}&limit=50`)).json();
    expect(byChar.data.map((x: { id: string }) => x.id)).not.toContain(g.id);
  } finally {
    await cancel(u, g.id);
  }
});

test("characterId null is the same as omitted", async () => {
  const res = await post({ characterId: null, faceMethod: "prompt_only" });
  expect(res.status(), await res.text()).toBe(202);
  const g = await res.json();
  await cancel(u, g.id);
  expect(g).toMatchObject({ characterId: null, faceMethod: "prompt_only" });
});

test("a face method without a character is 422 at faceMethod (one error)", async () => {
  const body = await expect422(await post({ faceMethod: "instantid" }), "faceMethod");
  expect(body.errors).toEqual([{ path: "faceMethod", message: "Needs a character. Without one, only prompt_only is available." }]);
});

test("a character's generation still defaults to instantid", async () => {
  const res = await post({ characterId: u.charId });
  expect(res.status(), await res.text()).toBe(202);
  const g = await res.json();
  await cancel(u, g.id);
  expect(g).toMatchObject({ characterId: u.charId, faceMethod: "instantid" });
});

test("someone else's or an unknown characterId is still 404", async () => {
  await expectProblem(await post({ characterId: "00000000-0000-4000-8000-000000000000" }), 404, "NOT_FOUND");
});

test("a finished no-character generation: images without a face score, Animate refused, delete removes its files", async () => {
  db(); // loads the env for the storage helpers
  const { id } = await seedGeneration(u.userId, null, {
    faceMethod: "prompt_only",
    numImages: 2,
    images: [
      { position: 0, arcface: null, faceDetected: false },
      { position: 1, arcface: null, faceDetected: true },
    ],
  });
  const prefix = `u/${u.userId}/gen/${id}/`;
  expect(await countPrefix(prefix)).toBe(4); // 2 images + 2 thumbnails

  const g = await (await u.ctx.get(`/api/v1/generations/${id}`)).json();
  expect(g).toMatchObject({ characterId: null, status: "succeeded" });
  expect(g.images).toHaveLength(2);
  for (const im of g.images) {
    expect(im.scores).toMatchObject({ arcface: null, identityPass: null });
    expect(im.url).toContain(`/gen/${id}/`);
    expect(im.url).not.toContain("/c/");
  }

  // A video belongs to a character: an image made without one cannot be animated (422, nothing queued).
  const imageId = g.images[0].id as string;
  const vid = await u.ctx.post("/api/v1/videos", {
    data: { source: { kind: "generation_image", imageId }, prompt: "a slow cinematic push in" },
  });
  const vbody = await expect422(vid, "source");
  expect(vbody.errors[0].message).toMatch(/without a character/);
  const [{ n }] = await db()<{ n: number }[]>`select count(*)::int as n from videos where source_generation_id = ${id}`;
  expect(n).toBe(0);

  const del = await u.ctx.delete(`/api/v1/generations/${id}`);
  expect(del.status(), await del.text()).toBe(204);
  expect((await u.ctx.get(`/api/v1/generations/${id}`)).status()).toBe(404);
  expect(await countPrefix(prefix)).toBe(0);
});
