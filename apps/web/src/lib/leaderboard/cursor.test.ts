import { describe, expect, it } from "vitest";
import { decodeBenchCursor, encodeBenchCursor, isSortTimestamp, servedTime } from "./cursor";

const ID = "0b5e5e5e-1111-4222-8333-444455556666";
const raw = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

describe("bench list cursor", () => {
  it("round-trips a microsecond timestamp and an id", () => {
    const c = encodeBenchCursor("2003-04-05T06:07:08.890600Z", ID);
    expect(decodeBenchCursor(c)).toEqual({ t: "2003-04-05T06:07:08.890600Z", id: ID });
  });

  it("is null for no cursor", () => {
    expect(decodeBenchCursor(undefined)).toBeNull();
    expect(decodeBenchCursor("")).toBeNull();
  });

  // Hostile round: JS could parse these, Postgres could not, so the list answered 503.
  it.each(["1", "0", "2026", "-271821-04-20T00:00:00.000Z", "2026-12-08T23:41:07.000Z", "2026-02-31T00:00:00.000000Z", "1969-12-31T23:59:59.999999Z", "2026-12-08T24:00:00.000000Z", "garbage", "2026-12-08 23:41:07.000000+00"])(
    "refuses the timestamp %j",
    (t) => {
      expect(decodeBenchCursor(raw({ t, id: ID }))).toBe("invalid");
    },
  );

  it.each([
    ["not base64", "%%%"],
    ["too long", "a".repeat(201)],
    ["not an object", raw([1, 2])],
    ["a bad id", raw({ t: "2003-04-05T06:07:08.890600Z", id: "1;drop" })],
    ["an extra key", raw({ t: "2003-04-05T06:07:08.890600Z", id: ID, x: 1 })],
    ["a number t", raw({ t: 1, id: ID })],
  ])("refuses %s", (_n, c) => {
    expect(decodeBenchCursor(c)).toBe("invalid");
  });

  it("validates calendar days and serves the time to the millisecond", () => {
    expect(isSortTimestamp("2024-02-29T00:00:00.000000Z")).toBe(true);
    expect(isSortTimestamp("2023-02-29T00:00:00.000000Z")).toBe(false);
    expect(servedTime("2003-04-05T06:07:08.890600Z")).toBe("2003-04-05T06:07:08.890Z");
  });
});
