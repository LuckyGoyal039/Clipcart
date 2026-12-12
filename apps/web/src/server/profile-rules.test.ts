import { describe, expect, it } from "vitest";
import { MAX_USER_NAME, PROFILE_PATHS, profileProblem } from "./profile-rules";

describe("profileProblem (QA round 1: Better Auth stored any name or image)", () => {
  it("accepts ordinary bodies", () => {
    for (const body of [{}, { name: "Asha" }, { name: "N".repeat(MAX_USER_NAME) }, { name: "Émilie 李" }, { image: null }, { image: "https://lh3.googleusercontent.com/a/x" }]) {
      expect(profileProblem(body), JSON.stringify(body)).toBeNull();
    }
    expect(profileProblem(undefined)).toBeNull();
  });

  it("counts code points, not UTF-16 units", () => {
    expect(profileProblem({ name: "😀".repeat(MAX_USER_NAME) })).toBeNull();
    expect(profileProblem({ name: "😀".repeat(MAX_USER_NAME + 1) })).not.toBeNull();
  });

  it("refuses long names, control characters and non-text names", () => {
    for (const name of ["N".repeat(MAX_USER_NAME + 1), "N".repeat(200_000), "a\u0000b", "bell\u0007", "new\nline", "tab\tname", "del\u007f", 5, ["x"]]) {
      expect(profileProblem({ name }), String(name).slice(0, 20)).not.toBeNull();
    }
  });

  it("takes only https image links", () => {
    for (const image of ["javascript:alert(1)", "http://example.com/a.png", "data:image/png;base64,AAAA", "not a url", 7, `https://x.example/${"a".repeat(2100)}`]) {
      expect(profileProblem({ image }), String(image).slice(0, 30)).not.toBeNull();
    }
  });

  it("also takes the profile-photo path of a character photo (lib/avatar.ts), and nothing else relative", () => {
    expect(profileProblem({ image: "/api/v1/photos/0b9f3a52-6c1e-4d2a-9f3e-2a1b3c4d5e6f/avatar" })).toBeNull();
    for (const image of ["/api/v1/photos/x/avatar", "/api/v1/photos/0b9f3a52-6c1e-4d2a-9f3e-2a1b3c4d5e6f/avatar?x=1", "//evil.example/a.png", "/etc/passwd"]) {
      expect(profileProblem({ image }), image).not.toBeNull();
    }
  });

  it("guards sign-up and profile updates only", () => {
    expect([...PROFILE_PATHS].sort()).toEqual(["/sign-up/email", "/update-user"]);
  });
});
