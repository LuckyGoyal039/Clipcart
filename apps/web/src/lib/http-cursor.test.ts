import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ApiError, decodeCursor, encodeCursor } from "@/server/http";

const forge = (t: unknown, id: unknown = randomUUID()) => Buffer.from(JSON.stringify({ t, id })).toString("base64url");

describe("decodeCursor", () => {
  it("round-trips encodeCursor", () => {
    const at = new Date("2026-12-09T10:00:00.123Z");
    const id = randomUUID();
    expect(decodeCursor(encodeCursor(at, id))).toEqual({ t: at.toISOString(), id });
    expect(decodeCursor(undefined)).toBeNull();
  });

  it.each(["275760-09-13", "-001000-01-01T00:00:00Z", "+010000-01-01T00:00:00Z", "not a date", "", 12345, null])(
    "rejects the forged time %s with 422 (never a 500 later in SQL)",
    (t) => {
      try {
        decodeCursor(forge(t));
        throw new Error("accepted");
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).status).toBe(422);
        expect((e as ApiError).code).toBe("VALIDATION_FAILED");
      }
    },
  );

  it("accepts only what encodeCursor writes (an exact ISO time from 1970 on)", () => {
    expect(decodeCursor(forge("2026-12-09T10:00:00.123Z"))!.t).toBe("2026-12-09T10:00:00.123Z");
    for (const t of ["0001-01-01", "0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59Z", "2026-02-30T00:00:00.000Z"]) {
      expect(() => decodeCursor(forge(t)), t).toThrow(ApiError);
    }
  });

  it("rejects a bad id and garbage", () => {
    expect(() => decodeCursor(forge("2026-01-01", "x"))).toThrow(ApiError);
    expect(() => decodeCursor("%%%")).toThrow(ApiError);
    expect(() => decodeCursor("A".repeat(600))).toThrow(ApiError);
  });
});
