/** Shared by playwright.google.config.ts and e2e/google: the Google-on test server and its FAKE keys. */
export const GOOGLE_PORT = Number(process.env.E2E_GOOGLE_PORT ?? 3102);
export const GOOGLE_BASE = `http://localhost:${GOOGLE_PORT}`;
// Not real credentials: Google would reject them, and the tests never let a request reach Google.
export const FAKE_GOOGLE_CLIENT_ID = "000000000000-clipcarte2efake.apps.googleusercontent.com";
export const FAKE_GOOGLE_CLIENT_SECRET = "GOCSPX-e2e-fake-not-a-secret";
