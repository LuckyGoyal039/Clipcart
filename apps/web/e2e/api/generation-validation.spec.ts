/**
 * (Adopted from the hostile test round.) Hostile tester 1 - POST /api/v1/generations input contract for numImages + faceMethod
 * (FINAL-PLAN section 1 apps/web schemas.ts, section 4 generation-options spec; openapi
 * CreateGenerationRequest, Generation, Problem, ValidationFailed). Every 202 is cancelled at once.
 */
import { expect, test } from "@playwright/test";
import { MAX_SAFE, allKeys, cancel, cleanupUsers, expect422, gen, newUser, type User } from "../support/options-api";

let u: User;

test.beforeAll(async ({ playwright, baseURL }) => {
  u = await newUser(playwright, baseURL!, "val");
});
test.afterAll(cleanupUsers);

async function accepted(data: Record<string, unknown>) {
  const res = await gen(u, data);
  expect(res.status(), `${JSON.stringify(data)} -> ${await res.text()}`).toBe(202);
  const g = await res.json();
  await cancel(u, g.id);
  return g;
}

// ---------------------------------------------------------------- numImages limits (plan: int(1,4))

for (const n of [1, 2, 3, 4]) {
  test(`numImages ${n} is accepted and echoed`, async () => {
    const g = await accepted({ numImages: n });
    expect(g.numImages).toBe(n);
  });
}

for (const n of [0, 5, -1, 100, 2 ** 31, MAX_SAFE]) {
  test(`numImages ${n} is 422 at numImages with the range message`, async () => {
    const body = await expect422(await gen(u, { numImages: n }), "numImages");
    expect(body.errors.find((e) => e.path === "numImages")!.message).toBe("Must be between 1 and 4");
  });
}

for (const [label, v] of [
  ["1.5", 1.5],
  ["string '2'", "2"],
  ["true", true],
  ["null", null],
  ["array [2]", [2]],
  ["object", { n: 2 }],
  ["3.0000001", 3.0000001],
] as const) {
  test(`numImages type confusion: ${label} is 422 at numImages`, async () => {
    await expect422(await gen(u, { numImages: v }), "numImages");
  });
}

test("numImages omitted defaults to 1 (openapi default: 1)", async () => {
  const g = await accepted({});
  expect(g.numImages).toBe(1);
});

// ---------------------------------------------------------------- faceMethod

test("faceMethod prompt_only and instantid are accepted and echoed", async () => {
  expect((await accepted({ faceMethod: "prompt_only" })).faceMethod).toBe("prompt_only");
  expect((await accepted({ faceMethod: "instantid" })).faceMethod).toBe("instantid");
});

test("faceMethod omitted defaults to instantid", async () => {
  expect((await accepted({})).faceMethod).toBe("instantid");
});

test("faceMethod lora and lora_instantid are 422 at faceMethod naming the available methods", async () => {
  for (const m of ["lora", "lora_instantid"]) {
    const body = await expect422(await gen(u, { faceMethod: m }), "faceMethod");
    expect(body.errors.find((e) => e.path === "faceMethod")!.message).toMatch(/instantid and prompt_only/);
  }
});

for (const [label, v] of [
  ["upper case", "PROMPT_ONLY"],
  ["hyphen", "prompt-only"],
  ["leading space", " prompt_only"],
  ["empty", ""],
  ["null", null],
  ["number", 1],
  ["array", ["prompt_only"]],
  ["unknown", "foo"],
] as const) {
  test(`faceMethod ${label} is 422 at faceMethod`, async () => {
    await expect422(await gen(u, { faceMethod: v }), "faceMethod");
  });
}

test("two bad fields give 2 errors and the plural detail", async () => {
  const body = await expect422(await gen(u, { faceMethod: "lora", numImages: 5 }), "faceMethod");
  const paths = body.errors.map((e) => e.path).sort();
  expect(paths).toEqual(["faceMethod", "numImages"]);
  expect(body.detail).toBe("2 fields are invalid.");
});

test("identityStrength 1.5 is accepted with prompt_only, 1.51 is not (plan section 4: still validated)", async () => {
  const g = await accepted({ faceMethod: "prompt_only", numImages: 2, settings: { steps: 1, width: 768, height: 768, identityStrength: 1.5 } });
  expect(g.settings.identityStrength).toBe(1.5);
  await expect422(
    await gen(u, { faceMethod: "prompt_only", settings: { steps: 1, width: 768, height: 768, identityStrength: 1.51 } }),
    "settings.identityStrength",
  );
});

// ---------------------------------------------------------------- seed span (plan: seed + n - 1 <= MAX_SEED at path seed)

test("seed MAX_SAFE with numImages 1 is accepted and echoed exactly", async () => {
  const g = await accepted({ seed: MAX_SAFE, numImages: 1 });
  expect(g.seed).toBe(MAX_SAFE);
});

test("seed MAX_SAFE-3 with numImages 4 is accepted (last image seed == MAX_SAFE)", async () => {
  const g = await accepted({ seed: MAX_SAFE - 3, numImages: 4 });
  expect(g.seed).toBe(MAX_SAFE - 3);
  expect(g.numImages).toBe(4);
});

for (const [seed, n] of [
  [MAX_SAFE, 2],
  [MAX_SAFE - 1, 3],
  [MAX_SAFE - 2, 4],
  [MAX_SAFE, 4],
] as const) {
  test(`seed ${seed} with numImages ${n} is 422 only at seed with the span message`, async () => {
    const body = await expect422(await gen(u, { seed, numImages: n }), "seed");
    expect(body.errors).toEqual([{ path: "seed", message: `Must be at most ${MAX_SAFE - n + 1} when numImages is ${n}` }]);
    expect(body.detail).toBe("1 field is invalid.");
  });
}

test("seed MAX_SAFE with numImages 5 reports numImages, not a span error at seed", async () => {
  const body = await expect422(await gen(u, { seed: MAX_SAFE, numImages: 5 }), "numImages");
  expect(body.errors.map((e) => e.path)).toEqual(["numImages"]);
});

test("seed 2^53 (above the JS-safe max) is 422 at seed", async () => {
  // JSON text, so the value is exactly 2^53 on the wire.
  const res = await u.ctx.post("/api/v1/generations", {
    headers: { "Content-Type": "application/json" },
    data: `{"characterId":"${u.charId}","prompt":"p","numImages":1,"seed":9007199254740992,"settings":{"steps":1,"width":768,"height":768}}`,
  });
  await expect422(res, "seed");
});

for (const s of [-1, 1.5, "42"]) {
  test(`seed ${JSON.stringify(s)} with numImages 2 is 422 at seed`, async () => {
    await expect422(await gen(u, { seed: s, numImages: 2 }), "seed");
  });
}

test("seed null with numImages 4 draws a server seed with room for seed+3 (< 2^52)", async () => {
  for (let i = 0; i < 3; i++) {
    const g = await accepted({ seed: null, numImages: 4 });
    expect(Number.isSafeInteger(g.seed)).toBe(true);
    expect(g.seed).toBeGreaterThanOrEqual(0);
    expect(g.seed).toBeLessThan(2 ** 52);
    expect(Number.isSafeInteger(g.seed + 3)).toBe(true);
  }
});

// ---------------------------------------------------------------- wire shape (camelCase)

test("snake_case num_images / face_method are never taken as the options", async () => {
  for (const data of [{ num_images: 3 }, { face_method: "prompt_only" }]) {
    const res = await gen(u, data);
    if (res.status() === 202) {
      const g = await res.json();
      await cancel(u, g.id);
      expect(g.numImages).toBe(1);
      expect(g.faceMethod).toBe("instantid");
    } else {
      await expect422(res, "");
    }
  }
});

test("202 response: Generation shape, camelCase keys, Location, queued state", async () => {
  const res = await gen(u, { faceMethod: "prompt_only", numImages: 3 });
  expect(res.status()).toBe(202);
  const g = await res.json();
  try {
    expect(res.headers()["location"]).toBe(`/api/v1/generations/${g.id}`);
    for (const k of ["id", "characterId", "baseModel", "faceMethod", "prompt", "status", "stage", "progress", "images", "createdAt"])
      expect(g, k).toHaveProperty(k);
    expect(g).toMatchObject({ status: "queued", stage: "queued", progress: 0, images: [], error: null, numImages: 3, faceMethod: "prompt_only" });
    expect(typeof g.queuePosition).toBe("number");
    expect(allKeys(g).filter((k) => k.includes("_"))).toEqual([]);
    const got = await u.ctx.get(`/api/v1/generations/${g.id}`);
    expect(got.status()).toBe(200);
    const gg = await got.json();
    expect(gg.numImages).toBe(3);
    expect(gg.faceMethod).toBe("prompt_only");
    expect(gg.seed).toBe(g.seed);
  } finally {
    await cancel(u, g.id);
  }
});

test("cancel of a 4-image prompt_only generation keeps the options and is not deletable while queued", async () => {
  const res = await gen(u, { faceMethod: "prompt_only", numImages: 4 });
  expect(res.status()).toBe(202);
  const g = await res.json();
  const del = await u.ctx.delete(`/api/v1/generations/${g.id}`);
  expect(del.status()).toBe(409);
  const c = await u.ctx.post(`/api/v1/generations/${g.id}/cancel`);
  expect(c.status()).toBe(200);
  const cg = await c.json();
  expect(cg).toMatchObject({ status: "canceled", numImages: 4, faceMethod: "prompt_only", error: null });
});

test("list endpoint returns numImages and faceMethod for the user's generations", async () => {
  const g = await accepted({ faceMethod: "prompt_only", numImages: 2 });
  const res = await u.ctx.get(`/api/v1/generations?limit=50`);
  expect(res.status()).toBe(200);
  const body = await res.json();
  const row = body.data.find((x: { id: string }) => x.id === g.id);
  expect(row).toBeTruthy();
  expect(row.numImages).toBe(2);
  expect(row.faceMethod).toBe("prompt_only");
});
