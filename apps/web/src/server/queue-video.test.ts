/**
 * The cloud gate's reserve per video kind: a talking video (Kokoro + maybe a Ditto L4 clip) needs its own headroom,
 * an animate video the video one. Pure (env mocked; no DB, no server).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/env", () => ({ env: () => ({ VIDEO_RESERVE_USD: 0.1, TALKING_RESERVE_USD: 0.15 }) }));

const { reserveFor } = await import("./queue-video");
const { parseServerEnv } = await vi.importActual<typeof import("./env")>("./env");

const BASE = {
  DATABASE_URL: "postgresql://localhost/clipcart_fixture",
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3000",
  S3_ENDPOINT: "http://127.0.0.1:9000",
  S3_REGION: "auto",
  S3_ACCESS_KEY_ID: "fixture",
  S3_SECRET_ACCESS_KEY: "fixture",
  S3_BUCKET: "fixture",
};

describe("video reserve", () => {
  it("uses TALKING_RESERVE_USD for talking videos and VIDEO_RESERVE_USD for animate videos", () => {
    expect(reserveFor("generate_talking")).toBe(0.15);
    expect(reserveFor("generate_video")).toBe(0.1);
  });

  it("leaves the talking reserve unset by default (the rule picks it) and accepts 0 (off)", () => {
    const d = parseServerEnv(BASE);
    expect(d.ok && d.env.TALKING_RESERVE_USD).toBeUndefined();
    const off = parseServerEnv({ ...BASE, TALKING_RESERVE_USD: "0" });
    expect(off.ok && off.env.TALKING_RESERVE_USD).toBe(0);
    const bad = parseServerEnv({ ...BASE, TALKING_RESERVE_USD: "-1" });
    expect(bad.ok).toBe(false);
  });
});
