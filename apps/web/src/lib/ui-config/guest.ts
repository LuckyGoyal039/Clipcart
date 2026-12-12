/**
 * "Try it free" (server/guests.ts): the words and links a guest sees. A guest is signed in without an account and
 * can make one image; everything else asks them to sign up.
 */

/** Where "Try it free" lands: Create, with One photo picked (upload a photo of yourself, tick consent, make the image). */
export const GUEST_START_HREF = "/create?who=photo";
export const SIGN_UP_HREF = "/sign-up";

export const GUEST_COPY = {
  tryFree: "Try it free",
  tryFreeNote: "One free image, no account needed.",
  tryFreeFailed: "Could not start your free try",
  banner: "You're trying ClipCart as a guest — sign up to keep your image and make more.",
  signUp: "Sign up",
  menuName: "Guest",
  menuSubtitle: "Not signed up yet",
  noticeTitle: (what: string) => `Sign up to ${what}`,
  noticeBody: "Guests can make one free image. Sign up to keep it and to use everything else.",
} as const;
