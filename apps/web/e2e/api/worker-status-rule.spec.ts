/** (Adopted from the hostile round, tester 3.)
 * Pure status rule (FINAL-PLAN §0.1 / §0.2, src/lib/worker-status.ts). No server, no DB.
 */
import { expect, test } from "@playwright/test";
import { computeWorkerStatus, FRESH_S, WORKER_STATUS_LABEL, WORKER_STATUS_TITLE, type HeartbeatRow } from "../../src/lib/worker-status";

const row = (p: Partial<HeartbeatRow>): HeartbeatRow => ({ state: "idle", ageS: 5, kind: "local", jobTypes: ["generate"], ...p });

test.describe("computeWorkerStatus (plan §0.2)", () => {
  test("no rows -> offline", () => {
    expect(computeWorkerStatus([], "local")).toBe("offline");
  });

  test("modal mode: local rows never count -> on_demand", () => {
    expect(computeWorkerStatus([], "modal")).toBe("on_demand");
    expect(computeWorkerStatus([row({ state: "busy" })], "modal")).toBe("on_demand");
    expect(computeWorkerStatus([row({ state: "stopped" })], "modal")).toBe("on_demand");
  });

  test("modal mode: fresh Modal GPU rows map starting/busy/idle -> starting/busy/warm; stale or stopped do not", () => {
    const m = (p: Partial<HeartbeatRow>) => row({ kind: "modal", ...p });
    expect(computeWorkerStatus([m({ state: "starting" })], "modal")).toBe("starting");
    expect(computeWorkerStatus([m({ state: "busy" })], "modal")).toBe("busy");
    expect(computeWorkerStatus([m({ state: "idle" })], "modal")).toBe("warm");
    expect(computeWorkerStatus([m({ state: "idle", ageS: 120 })], "modal")).toBe("on_demand");
    expect(computeWorkerStatus([m({ state: "stopped" })], "modal")).toBe("on_demand");
    expect(computeWorkerStatus([m({ state: "busy", jobTypes: ["analyze_photos"] })], "modal")).toBe("on_demand");
    expect(computeWorkerStatus([m({ state: "idle", ageS: 50 }), m({ state: "busy", ageS: 3 })], "modal")).toBe("busy");
  });

  test("modal mode: a closed capacity gate wins over any heartbeat", () => {
    const busy = [row({ kind: "modal", state: "busy" })];
    for (const cap of ["paused_budget", "paused_owner", "unavailable"] as const) {
      expect(computeWorkerStatus(busy, "modal", cap)).toBe(cap);
      expect(WORKER_STATUS_LABEL[cap].length).toBeGreaterThan(0);
      expect(WORKER_STATUS_TITLE[cap].length).toBeGreaterThan(0);
    }
  });

  test("fresh boundary: 119 s counts, 120 s and 121 s do not (ageS < 120)", () => {
    expect(FRESH_S).toBe(120);
    expect(computeWorkerStatus([row({ ageS: 119 })], "local")).toBe("online");
    expect(computeWorkerStatus([row({ ageS: 120 })], "local")).toBe("offline");
    expect(computeWorkerStatus([row({ ageS: 121 })], "local")).toBe("offline");
  });

  test("each state of the freshest row maps: idle->online, busy->busy, starting->starting, paused->paused", () => {
    expect(computeWorkerStatus([row({ state: "idle" })], "local")).toBe("online");
    expect(computeWorkerStatus([row({ state: "busy" })], "local")).toBe("busy");
    expect(computeWorkerStatus([row({ state: "starting" })], "local")).toBe("starting");
    expect(computeWorkerStatus([row({ state: "paused" })], "local")).toBe("paused");
  });

  test("a fresh stopped row never counts", () => {
    expect(computeWorkerStatus([row({ state: "stopped", ageS: 1 })], "local")).toBe("offline");
  });

  test("analyzer-only row (job_types without generate) never counts, even fresh and idle", () => {
    expect(computeWorkerStatus([row({ jobTypes: ["analyze_photos"] })], "local")).toBe("offline");
    expect(computeWorkerStatus([row({ jobTypes: [] })], "local")).toBe("offline");
  });

  test("a worker that runs generate and analyze_photos counts", () => {
    expect(computeWorkerStatus([row({ jobTypes: ["generate", "analyze_photos"], state: "busy" })], "local")).toBe("busy");
  });

  test("bench and modal kind rows never count in local mode", () => {
    expect(computeWorkerStatus([row({ kind: "bench" })], "local")).toBe("offline");
    expect(computeWorkerStatus([row({ kind: "modal" })], "local")).toBe("offline");
  });

  test("an analyzer-only fresh row next to a paused generate row: the generate row decides", () => {
    const rows = [row({ jobTypes: ["analyze_photos"], state: "idle", ageS: 1 }), row({ state: "paused", ageS: 30 })];
    expect(computeWorkerStatus(rows, "local")).toBe("paused");
  });

  test("a stale idle row next to a fresh busy row -> busy", () => {
    expect(computeWorkerStatus([row({ state: "idle", ageS: 200 }), row({ state: "busy", ageS: 10 })], "local")).toBe("busy");
  });

  test("a fresh stopped row next to an older fresh idle row -> online (stopped is dropped, not 'freshest')", () => {
    expect(computeWorkerStatus([row({ state: "stopped", ageS: 1 }), row({ state: "idle", ageS: 60 })], "local")).toBe("online");
  });

  test("plan §0.2: the FRESHEST row decides (fresher busy row beats an older idle row)", () => {
    // "The freshest row maps idle to online, busy to busy, starting to starting and paused to paused."
    const rows = [row({ state: "idle", ageS: 90 }), row({ state: "busy", ageS: 3 })];
    expect(computeWorkerStatus(rows, "local")).toBe("busy");
  });

  test("plan §0.2: the freshest row decides regardless of input order (paused fresher than idle)", () => {
    const rows = [row({ state: "paused", ageS: 2 }), row({ state: "idle", ageS: 100 })];
    expect(computeWorkerStatus(rows, "local")).toBe("paused");
  });

  test("an unknown state string is ignored rather than crashing", () => {
    expect(computeWorkerStatus([row({ state: "exploded" })], "local")).toBe("offline");
  });

  test("the input array is not mutated", () => {
    const rows = [row({ state: "idle", ageS: 50 }), row({ state: "busy", ageS: 1 })];
    const copy = JSON.parse(JSON.stringify(rows));
    computeWorkerStatus(rows, "local");
    expect(rows).toEqual(copy);
  });
});

test.describe("labels and titles (plan §3.3)", () => {
  test("the labels are exactly the plan's (cloud-first wording for the states a cloud GPU shows)", () => {
    expect(WORKER_STATUS_LABEL).toEqual({
      online: "GPU worker online",
      busy: "Cloud GPU busy",
      starting: "Cloud GPU starting",
      paused: "Paused",
      offline: "GPU worker offline",
      on_demand: "Cloud GPU on demand",
      warm: "Cloud GPU ready",
      paused_budget: "Paused: budget used up",
      paused_owner: "Paused by the owner",
      unavailable: "Cloud GPU unavailable",
    });
  });

  test("the offline title is the plan's exact sentence", () => {
    expect(WORKER_STATUS_TITLE.offline).toBe(
      "New images wait in the queue. If no worker starts within 30 minutes they fail, and failed images do not count against your daily limit.",
    );
  });
});
