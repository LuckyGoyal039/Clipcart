/** Pure rules (no server needed): capacity gate, reset dates, badge states and their words. */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { decideCapacity, nextUtcMidnight, nextUtcMonth } from "../../src/lib/capacity-rule";
import { WORKER_STATUS_LABEL, WORKER_STATUS_TITLE, computeWorkerStatus } from "../../src/lib/worker-status";

const B = { daily: 0.6, monthly: 16 };
const none = { controlState: null, controlReason: null };

test("gate boundaries are inclusive and monthly wins", () => {
  const now = new Date("2026-12-31T23:59:59.999Z");
  expect(decideCapacity({ today: 0.5999, month: 15.99, ...none }, B, now).state).toBe("ok");
  expect(decideCapacity({ today: 0.6, month: 1, ...none }, B, now)).toMatchObject({ state: "paused_budget", budget: "daily" });
  const m = decideCapacity({ today: 0.6, month: 16, ...none }, B, now);
  expect(m).toMatchObject({ state: "paused_budget", budget: "monthly", resetsAt: "2027-01-01T00:00:00.000Z" });
  expect(m.message).toContain("2027-01-01");
});

test("reset dates roll over the year and the month in UTC", () => {
  expect(nextUtcMidnight(new Date("2026-12-31T23:59:59.999Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
  expect(nextUtcMidnight(new Date("2027-01-01T00:00:00.000Z")).toISOString()).toBe("2027-01-02T00:00:00.000Z");
  expect(nextUtcMonth(new Date("2027-01-31T23:00:00.000Z")).toISOString()).toBe("2027-02-01T00:00:00.000Z");
  // IST evening of the 31st is already the 1st... no: 2026-12-31T20:00+05:30 = 14:30Z, still December in UTC
  expect(nextUtcMonth(new Date("2026-12-31T20:00:00+05:30")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
});

test("owner pause and breaker beat the budget; unknown control reasons do not pause", () => {
  const now = new Date();
  expect(decideCapacity({ today: 9, month: 99, controlState: "paused", controlReason: "killed" }, B, now).state).toBe("paused_owner");
  expect(decideCapacity({ today: 0, month: 0, controlState: "paused", controlReason: "breaker_open" }, B, now).state).toBe("unavailable");
  // the sweep writes over_budget too; the web recomputes the budget itself, so this alone must not pause
  expect(decideCapacity({ today: 0, month: 0, controlState: "paused", controlReason: "over_budget" }, B, now).state).toBe("ok");
});

test("badge: every cloud state, capacity first, stale or non-generate rows ignored", () => {
  const hb = (state: string, ageS = 5, jobTypes = ["generate"]) => ({ state, ageS, kind: "modal", jobTypes });
  expect(computeWorkerStatus([], "modal")).toBe("on_demand");
  expect(computeWorkerStatus([hb("starting")], "modal")).toBe("starting");
  expect(computeWorkerStatus([hb("busy")], "modal")).toBe("busy");
  expect(computeWorkerStatus([hb("idle")], "modal")).toBe("warm");
  expect(computeWorkerStatus([hb("idle", 500)], "modal")).toBe("on_demand");
  expect(computeWorkerStatus([hb("busy", 5, ["analyze_photos"])], "modal")).toBe("on_demand");
  expect(computeWorkerStatus([hb("busy")], "modal", "paused_owner")).toBe("paused_owner");
  expect(computeWorkerStatus([hb("busy")], "modal", "paused_budget")).toBe("paused_budget");
  expect(computeWorkerStatus([hb("busy")], "modal", "unavailable")).toBe("unavailable");
  // freshest wins: a dead container's idle row vs a new starting row
  expect(computeWorkerStatus([hb("idle", 100), hb("starting", 2)], "modal")).toBe("starting");
  // a local (laptop) row never counts in modal mode
  expect(computeWorkerStatus([{ state: "idle", ageS: 1, kind: "local", jobTypes: ["generate"] }], "modal")).toBe("on_demand");
});

test("no laptop words in any cloud badge text", () => {
  for (const s of ["on_demand", "starting", "busy", "warm", "paused_budget", "paused_owner", "unavailable"] as const) {
    expect(`${WORKER_STATUS_LABEL[s]} ${WORKER_STATUS_TITLE[s]}`).not.toMatch(/laptop|local worker|GPU worker/i);
  }
});

test("no laptop words in user-facing app text (components + app, excluding stories/tests/leaderboard)", () => {
  const root = path.resolve(__dirname, "../../src");
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) { if (!/leaderboard|__tests__/.test(f.name)) walk(p); continue; }
      if (!/\.tsx$/.test(f.name) || /\.(stories|test)\.tsx$/.test(f.name)) continue;
      fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => {
        const t = line.trim();
        if (/laptop/i.test(t) && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*")) hits.push(`${path.relative(root, p)}:${i + 1}: ${t.slice(0, 120)}`);
      });
    }
  };
  walk(path.join(root, "components"));
  walk(path.join(root, "app"));
  expect(hits, hits.join("\n")).toEqual([]);
});
