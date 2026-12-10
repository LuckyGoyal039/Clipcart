/**
 * The "GPU worker" badge: the pure status rule (truth table) and the endpoint. This test NEVER writes heartbeat
 * rows, so it can never make a real user's badge say "online".
 */
import { expect, test } from "@playwright/test";
import { computeWorkerStatus, FRESH_S, type HeartbeatRow } from "../../src/lib/worker-status";
import { deleteTestUsers, testEmail } from "../support/cleanup";
import { expectProblem } from "../support/options-api";

const row = (p: Partial<HeartbeatRow> = {}): HeartbeatRow => ({ state: "idle", ageS: 5, kind: "local", jobTypes: ["generate"], ...p });

test("status rule: truth table", () => {
  expect(computeWorkerStatus([], "local")).toBe("offline");
  expect(computeWorkerStatus([row({ ageS: FRESH_S - 1 })], "local")).toBe("online");
  expect(computeWorkerStatus([row({ ageS: FRESH_S + 1 })], "local")).toBe("offline");
  expect(computeWorkerStatus([row({ ageS: FRESH_S })], "local")).toBe("offline");
  expect(computeWorkerStatus([row({ state: "stopped" })], "local")).toBe("offline");
  expect(computeWorkerStatus([row({ state: "idle" })], "local")).toBe("online");
  expect(computeWorkerStatus([row({ state: "busy" })], "local")).toBe("busy");
  expect(computeWorkerStatus([row({ state: "starting" })], "local")).toBe("starting");
  expect(computeWorkerStatus([row({ state: "paused" })], "local")).toBe("paused");
  expect(computeWorkerStatus([row({ state: "weird" })], "local")).toBe("offline");
  // a CPU-only photo analyzer (no "generate") and a bench run never count
  expect(computeWorkerStatus([row({ jobTypes: ["analyze_photos"] })], "local")).toBe("offline");
  expect(computeWorkerStatus([row({ kind: "bench" })], "local")).toBe("offline");
  expect(computeWorkerStatus([row({ kind: "modal" })], "local")).toBe("offline");
  // several rows: the FRESHEST counted row decides, in any input order
  expect(computeWorkerStatus([row({ state: "idle", ageS: 20 }), row({ state: "busy", ageS: 2 })], "local")).toBe("busy");
  expect(computeWorkerStatus([row({ state: "paused", ageS: 2 }), row({ state: "idle", ageS: 100 })], "local")).toBe("paused");
  expect(computeWorkerStatus([row({ state: "busy", ageS: 2 }), row({ state: "idle", ageS: 500 })], "local")).toBe("busy");
  // crash + restart: the dead pid's idle row (30 s old) loses to the new pid's "starting" row
  expect(computeWorkerStatus([row({ state: "idle", ageS: 30 }), row({ state: "starting", ageS: 0 })], "local")).toBe("starting");
  // a stopped row is dropped, not "freshest"; an analyzer row fresher than a paused GPU row never counts
  expect(computeWorkerStatus([row({ state: "stopped", ageS: 1 }), row({ state: "idle", ageS: 60 })], "local")).toBe("online");
  expect(computeWorkerStatus([row({ state: "paused", ageS: 40 }), row({ jobTypes: ["analyze_photos"], ageS: 0 })], "local")).toBe("paused");
  // Modal mode: only Modal GPU containers count (idle = warm); none = on demand; the capacity gate wins
  expect(computeWorkerStatus([], "modal")).toBe("on_demand");
  expect(computeWorkerStatus([row()], "modal")).toBe("on_demand");
  expect(computeWorkerStatus([row({ kind: "modal" })], "modal")).toBe("warm");
  expect(computeWorkerStatus([row({ kind: "modal", state: "busy" })], "modal")).toBe("busy");
  expect(computeWorkerStatus([row({ kind: "modal", jobTypes: ["analyze_photos"] })], "modal")).toBe("on_demand");
  expect(computeWorkerStatus([row({ kind: "modal", state: "busy" })], "modal", "paused_budget")).toBe("paused_budget");
});

test("GET /api/v1/worker-status: 401 signed out, 200 with a known state signed in", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL });
  await expectProblem(await anon.get("/api/v1/worker-status"), 401, "UNAUTHENTICATED");
  await anon.dispose();

  const email = testEmail("ws-");
  const ctx = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
  try {
    const up = await ctx.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "Status" } });
    expect(up.status(), await up.text()).toBe(200);
    const res = await ctx.get("/api/v1/worker-status");
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toBe("private, max-age=15");
    const body = await res.json();
    expect(["local", "modal"]).toContain(body.mode);
    expect(["online", "busy", "starting", "paused", "offline", "on_demand"]).toContain(body.state);
    expect(body.lastSeenAt === null || !Number.isNaN(Date.parse(body.lastSeenAt))).toBe(true);
    expect(Object.keys(body).sort()).toEqual(["lastSeenAt", "mode", "state"]);
  } finally {
    await ctx.dispose();
    await deleteTestUsers([email]);
  }
});
