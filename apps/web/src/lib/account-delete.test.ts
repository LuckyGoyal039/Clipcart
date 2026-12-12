import { describe, expect, it } from "vitest";
import {
  FRESH_SIGN_IN_MS,
  REAUTH_RETURN_PATH,
  confirmationMatches,
  decideDelete,
  deleteCheckFor,
  isFreshSignIn,
} from "./account-delete";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const EMAIL = "e2e-gdel-unit@test.clipcart.local";
const minutesAgo = (m: number) => new Date(NOW - m * 60_000);
const base = { email: EMAIL, confirmEmail: EMAIL, now: NOW };

describe("confirmation phrase (the account email)", () => {
  it("matches the email with other case and surrounding spaces", () => {
    expect(confirmationMatches(`  ${EMAIL.toUpperCase()} `, EMAIL)).toBe(true);
  });
  it("refuses another email, a prefix, an empty string and an empty account email", () => {
    expect(confirmationMatches("someone@test.clipcart.local", EMAIL)).toBe(false);
    expect(confirmationMatches(EMAIL.slice(0, -1), EMAIL)).toBe(false);
    expect(confirmationMatches("", EMAIL)).toBe(false);
    expect(confirmationMatches("", "")).toBe(false);
  });
});

describe("fresh sign-in", () => {
  it("is fresh just after sign-in and up to the window, stale at and after it", () => {
    expect(isFreshSignIn(minutesAgo(0), NOW)).toBe(true);
    expect(isFreshSignIn(minutesAgo(9), NOW)).toBe(true);
    expect(isFreshSignIn(new Date(NOW - FRESH_SIGN_IN_MS + 1), NOW)).toBe(true);
    expect(isFreshSignIn(new Date(NOW - FRESH_SIGN_IN_MS), NOW)).toBe(false);
    expect(isFreshSignIn(minutesAgo(11), NOW)).toBe(false);
    expect(isFreshSignIn(minutesAgo(60 * 24 * 6), NOW)).toBe(false);
  });
  it("accepts ISO strings (the session as JSON)", () => {
    expect(isFreshSignIn(minutesAgo(2).toISOString(), NOW)).toBe(true);
    expect(isFreshSignIn(minutesAgo(30).toISOString(), NOW)).toBe(false);
  });
  it("treats missing, invalid and far-future dates as stale", () => {
    expect(isFreshSignIn(null, NOW)).toBe(false);
    expect(isFreshSignIn(undefined, NOW)).toBe(false);
    expect(isFreshSignIn("not a date", NOW)).toBe(false);
    expect(isFreshSignIn(new Date(NOW + 5 * 60_000), NOW)).toBe(false);
    expect(isFreshSignIn(new Date(NOW + 10_000), NOW)).toBe(true); // small clock skew is fine
  });
});

describe("which re-check the dialog shows", () => {
  it("password users always get the password, even with a fresh session", () => {
    expect(deleteCheckFor(true, minutesAgo(1), NOW)).toBe("password");
    expect(deleteCheckFor(true, minutesAgo(600), NOW)).toBe("password");
  });
  it("users with no password: fresh session, or sign in again", () => {
    expect(deleteCheckFor(false, minutesAgo(1), NOW)).toBe("fresh-session");
    expect(deleteCheckFor(false, minutesAgo(30), NOW)).toBe("sign-in-again");
    expect(deleteCheckFor(false, null, NOW)).toBe("sign-in-again");
  });
  it("Google sends the person back to the Account page with the dialog open", () => {
    expect(REAUTH_RETURN_PATH).toBe("/profile?deleting=1");
  });
});

describe("server decision", () => {
  it("a Google-only user with a fresh session can delete without a password", () => {
    expect(decideDelete({ ...base, hasPassword: false, sessionCreatedAt: minutesAgo(3) })).toEqual({ ok: true, verify: "fresh-session" });
  });
  it("a Google-only user with a stale session cannot", () => {
    expect(decideDelete({ ...base, hasPassword: false, sessionCreatedAt: minutesAgo(11) })).toEqual({ ok: false, code: "REAUTH_REQUIRED" });
    expect(decideDelete({ ...base, hasPassword: false, sessionCreatedAt: minutesAgo(60 * 24) })).toEqual({ ok: false, code: "REAUTH_REQUIRED" });
  });
  it("a password user still needs the password, fresh session or not", () => {
    expect(decideDelete({ ...base, hasPassword: true, sessionCreatedAt: minutesAgo(1) })).toEqual({ ok: false, code: "PASSWORD_REQUIRED" });
    expect(decideDelete({ ...base, hasPassword: true, sessionCreatedAt: minutesAgo(1), password: "" })).toEqual({ ok: false, code: "PASSWORD_REQUIRED" });
    expect(decideDelete({ ...base, hasPassword: true, sessionCreatedAt: minutesAgo(1), password: "pw" })).toEqual({
      ok: true,
      verify: "password",
      password: "pw",
    });
  });
  it("a password in the request is always checked, also for a user with no password (who then fails it)", () => {
    expect(decideDelete({ ...base, hasPassword: false, sessionCreatedAt: minutesAgo(1), password: "guess" })).toEqual({
      ok: true,
      verify: "password",
      password: "guess",
    });
  });
  it("a wrong confirmation phrase is refused first, for every kind of user", () => {
    for (const hasPassword of [true, false]) {
      expect(
        decideDelete({ ...base, confirmEmail: "other@test.clipcart.local", hasPassword, sessionCreatedAt: minutesAgo(1), password: "pw" }),
      ).toEqual({ ok: false, code: "CONFIRMATION_MISMATCH" });
      expect(decideDelete({ ...base, confirmEmail: "", hasPassword, sessionCreatedAt: minutesAgo(1) })).toEqual({
        ok: false,
        code: "CONFIRMATION_MISMATCH",
      });
    }
  });
});
