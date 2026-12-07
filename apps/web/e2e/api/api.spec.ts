import { expect, test, type APIRequestContext } from "@playwright/test";
import { deleteTestUsers, testEmail } from "../support/cleanup";

const emailA = testEmail("api-a-");
const emailB = testEmail("api-b-");
let a: APIRequestContext;
let b: APIRequestContext;
let charA: string;

async function signUp(ctx: APIRequestContext, email: string) {
  const res = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "API Tester" } });
  expect(res.status()).toBe(200);
}

function expectProblem(body: Record<string, unknown>, status: number, code: string) {
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(typeof body.title).toBe("string");
  expect(body.type).toBe(`https://clipcart.dev/errors/${code.toLowerCase().replace(/_/g, "-")}`);
  expect(body.requestId).toMatch(/^req_/);
}

test.beforeAll(async ({ playwright, baseURL }) => {
  const opts = { baseURL, extraHTTPHeaders: { Origin: baseURL! } };
  a = await playwright.request.newContext(opts);
  b = await playwright.request.newContext(opts);
  await signUp(a, emailA);
  await signUp(b, emailB);
  const res = await a.post("/api/v1/characters", { data: { name: "API Char", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(res.status()).toBe(201);
  charA = (await res.json()).id;
});

test.afterAll(async () => {
  await a?.dispose();
  await b?.dispose();
  await deleteTestUsers([emailA, emailB]);
});

test("auth required: 401 problem+json with request id", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL });
  for (const [method, path] of [
    ["GET", "/api/v1/me"],
    ["GET", "/api/v1/characters"],
    ["POST", "/api/v1/generations"],
    ["GET", "/api/v1/generations/00000000-0000-4000-8000-000000000000"],
  ] as const) {
    const res = await anon.fetch(path, { method, data: method === "POST" ? {} : undefined });
    expect(res.status(), `${method} ${path}`).toBe(401);
    expect(res.headers()["content-type"]).toContain("application/problem+json");
    expect(res.headers()["x-request-id"]).toMatch(/^req_/);
    const body = await res.json();
    expectProblem(body, 401, "UNAUTHENTICATED");
    expect(body.requestId).toBe(res.headers()["x-request-id"]);
  }
  await anon.dispose();
});

test("me returns the signed-in user", async () => {
  const res = await a.get("/api/v1/me");
  expect(res.status()).toBe(200);
  const me = await res.json();
  expect(me.email).toBe(emailA);
  expect(me.limits.queuedJobs).toBe(3);
});

test("character validation: consent and name are required", async () => {
  const res = await a.post("/api/v1/characters", { data: { name: "", consent: { accepted: false, version: "x" }, extra: 1 } });
  expect(res.status()).toBe(422);
  const body = await res.json();
  expectProblem(body, 422, "VALIDATION_FAILED");
  const paths = body.errors.map((e: { path: string }) => e.path);
  expect(paths).toEqual(expect.arrayContaining(["name", "consent.accepted", ""]));

  const dup = await a.post("/api/v1/characters", { data: { name: "API Char", consent: { accepted: true, version: "2026-12-v1" } } });
  expect(dup.status()).toBe(409);
  expectProblem(await dup.json(), 409, "CHARACTER_NAME_TAKEN");
});

test("generation validation follows the worker contract limits", async () => {
  const res = await a.post("/api/v1/generations", {
    data: {
      characterId: charA,
      prompt: "   ",
      negativePrompt: "x".repeat(501),
      seed: -1,
      numImages: 5,
      faceMethod: "lora",
      settings: { steps: 51, guidanceScale: 0.5, width: 1000, height: 1217, identityStrength: 1.6, bogus: true },
    },
  });
  expect(res.status()).toBe(422);
  const body = await res.json();
  expectProblem(body, 422, "VALIDATION_FAILED");
  const paths = body.errors.map((e: { path: string }) => e.path);
  expect(paths).toEqual(
    expect.arrayContaining([
      "prompt",
      "negativePrompt",
      "seed",
      "numImages",
      "faceMethod",
      "settings.steps",
      "settings.guidanceScale",
      "settings.width",
      "settings.height",
      "settings.identityStrength",
      "settings",
    ]),
  );

  const tooLong = await a.post("/api/v1/generations", { data: { characterId: charA, prompt: "a".repeat(1001) } });
  expect(tooLong.status()).toBe(422);
});

test("generation needs a reference photo", async () => {
  const res = await a.post("/api/v1/generations", { data: { characterId: charA, prompt: "a portrait" } });
  expect(res.status()).toBe(409);
  expectProblem(await res.json(), 409, "NOT_ENOUGH_PHOTOS");
});

test("upload validation rejects unsupported files", async () => {
  const res = await a.post(`/api/v1/characters/${charA}/photos/uploads`, {
    data: { files: [{ fileName: "x.gif", contentType: "image/gif", sizeBytes: 10 }, { fileName: "big.jpg", contentType: "image/jpeg", sizeBytes: 5_242_881 }] },
  });
  expect(res.status()).toBe(422);
  const paths = (await res.json()).errors.map((e: { path: string }) => e.path);
  expect(paths).toEqual(expect.arrayContaining(["files.0.contentType", "files.1.sizeBytes"]));
});

test("another user's character is a 404, never a 403", async () => {
  for (const [method, path, data] of [
    ["GET", `/api/v1/characters/${charA}`, undefined],
    ["DELETE", `/api/v1/characters/${charA}`, undefined],
    ["GET", `/api/v1/characters/${charA}/photos`, undefined],
    ["POST", `/api/v1/characters/${charA}/photos/uploads`, { files: [{ fileName: "a.jpg", contentType: "image/jpeg", sizeBytes: 100 }] }],
    ["POST", "/api/v1/generations", { characterId: charA, prompt: "a portrait" }],
  ] as const) {
    const res = await b.fetch(path, { method, data });
    expect(res.status(), `${method} ${path}`).toBe(404);
    expectProblem(await res.json(), 404, "NOT_FOUND");
  }
  // B's list does not show A's character; A still has it.
  expect((await (await b.get("/api/v1/characters")).json()).data).toHaveLength(0);
  expect((await a.get(`/api/v1/characters/${charA}`)).status()).toBe(200);
});

test("malformed ids and cursors are handled", async () => {
  expect((await a.get("/api/v1/characters/not-a-uuid")).status()).toBe(404);
  const res = await a.get("/api/v1/generations?cursor=garbage");
  expect(res.status()).toBe(422);
  expect((await a.get("/api/v1/generations?limit=0")).status()).toBe(422);
});
