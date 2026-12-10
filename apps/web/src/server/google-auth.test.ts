import { describe, expect, it } from "vitest";
import { oauthErrorTarget, safeOAuthErrorCode } from "./google-auth";

const BASE = "http://localhost:3000";

describe("safeOAuthErrorCode", () => {
  it("keeps plain codes", () => {
    expect(safeOAuthErrorCode("state_mismatch")).toBe("state_mismatch");
    expect(safeOAuthErrorCode("access_denied")).toBe("access_denied");
  });
  it.each([null, undefined, "", "//evil.example", "https://evil.example", "a\r\nLocation: x", "<script>", "x".repeat(65), "a%20b"])(
    "turns %j into unknown",
    (raw) => expect(safeOAuthErrorCode(raw)).toBe("unknown"),
  );
});

describe("oauthErrorTarget", () => {
  it("signed out -> /sign-in with the code", () => {
    expect(oauthErrorTarget(BASE, "state_mismatch", false, false).toString()).toBe(`${BASE}/sign-in?error=state_mismatch`);
    expect(oauthErrorTarget(BASE, "state_mismatch", false, true).toString()).toBe(`${BASE}/sign-in?error=state_mismatch`);
  });
  it("signed in with Google on -> /connect-google with the code", () => {
    expect(oauthErrorTarget(BASE, "//evil.example", true, true).toString()).toBe(`${BASE}/connect-google?error=unknown`);
  });
  it("signed in with Google off -> /create, no code", () => {
    expect(oauthErrorTarget(BASE, "state_mismatch", true, false).toString()).toBe(`${BASE}/create`);
  });
  it("uses only the configured origin: path, query and hash of the base are ignored", () => {
    const u = oauthErrorTarget("https://app.example.com/some/path?x=1#h", "access_denied", false, false);
    expect(u.toString()).toBe("https://app.example.com/sign-in?error=access_denied");
  });
  it("hostile codes never change the host or path", () => {
    for (const raw of ["//evil.example", "https://evil.example/x", "/\evil.example", "@evil.example"]) {
      const u = oauthErrorTarget(BASE, raw, false, false);
      expect(u.origin).toBe(BASE);
      expect(u.pathname + u.search).toBe("/sign-in?error=unknown");
    }
  });
});
