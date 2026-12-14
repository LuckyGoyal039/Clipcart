import { describe, expect, it } from "vitest";
import { POLL_FAST_MS, POLL_SLOW_AFTER_MS, POLL_SLOW_MS, apiKey, flattenPages, liveKey, makeQueryClient, pagesKey, pollDelay, shouldRetry, withCursor } from "./query";

describe("pollDelay", () => {
  const t0 = Date.parse("2026-12-14T10:00:00Z");
  it("is fast while the job is young, slow from 30 s on", () => {
    expect(pollDelay(t0, t0)).toBe(POLL_FAST_MS);
    expect(pollDelay(t0, t0 + POLL_SLOW_AFTER_MS - 1)).toBe(POLL_FAST_MS);
    expect(pollDelay(t0, t0 + POLL_SLOW_AFTER_MS)).toBe(POLL_SLOW_MS);
  });
  it("takes an ISO string (a resource's createdAt) or a number", () => {
    expect(pollDelay("2026-12-14T10:00:00Z", t0 + 60_000)).toBe(POLL_SLOW_MS);
  });
  it("an unreadable time polls fast rather than never", () => {
    expect(pollDelay("not a date", t0)).toBe(POLL_FAST_MS);
  });
});

describe("shouldRetry", () => {
  const network = { code: "NETWORK_ERROR", status: 0 };
  it("retries a network error once", () => {
    expect(shouldRetry(0, network)).toBe(true);
    expect(shouldRetry(1, network)).toBe(false);
  });
  it("never retries an answer from the server", () => {
    expect(shouldRetry(0, { code: "NOT_FOUND", status: 404 })).toBe(false);
    expect(shouldRetry(0, { code: "HTTP_500", status: 500 })).toBe(false);
    expect(shouldRetry(0, new Error("boom"))).toBe(false);
    expect(shouldRetry(0, null)).toBe(false);
  });
});

describe("flattenPages", () => {
  it("joins pages in order and shows an id that moved to a later page once", () => {
    const pages = [{ data: [{ id: "a" }, { id: "b" }] }, { data: [{ id: "b" }, { id: "c" }] }];
    expect(flattenPages(pages).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });
  it("no pages yet is an empty list", () => {
    expect(flattenPages(undefined)).toEqual([]);
  });
});

describe("withCursor", () => {
  it("adds the cursor to an existing query string, encoded", () => {
    expect(withCursor("/api/v1/videos?limit=24", "a b/c")).toBe("/api/v1/videos?limit=24&cursor=a%20b%2Fc");
  });
  it("starts the query string when there is none, and leaves the first page alone", () => {
    expect(withCursor("/api/v1/x", "c1")).toBe("/api/v1/x?cursor=c1");
    expect(withCursor("/api/v1/x?limit=1", null)).toBe("/api/v1/x?limit=1");
  });
});

describe("keys and client", () => {
  it("the three caches never collide for the same path", () => {
    const p = "/api/v1/generations/1";
    expect(new Set([apiKey(p), pagesKey(p), liveKey(p)].map((k) => JSON.stringify(k))).size).toBe(3);
  });
  it("defaults: ask again on every mount, refresh on tab focus, retry rule wired in", () => {
    const d = makeQueryClient().getDefaultOptions().queries!;
    expect(d.staleTime).toBe(0);
    expect(d.refetchOnWindowFocus).toBe(true);
    expect(d.retry).toBe(shouldRetry);
  });
});
