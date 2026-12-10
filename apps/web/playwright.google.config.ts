import { defineConfig, devices } from "@playwright/test";
import { GOOGLE_BASE as BASE, GOOGLE_PORT as PORT, FAKE_GOOGLE_CLIENT_ID, FAKE_GOOGLE_CLIENT_SECRET } from "./e2e/support/google-env";
import path from "node:path";
import { TOKEN_LOG } from "./e2e/google/on-support";
import { loadEnvFile } from "./src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "./e2e/support/run-id";

/**
 * Google-on UI tests (e2e/google) with FAKE Google keys: the button, the authorize request it builds, and the
 * signed-in /connect-google page. Google's hosts are stubbed in the browser, so nothing reaches Google and no
 * real Google account is needed. Inside the server, e2e/support/google-token-stub.cjs answers Google's token
 * endpoint, so the on-*.spec.ts flows run the real callback end to end. Run: pnpm --filter web test:e2e:google
 *
 * Its own production server (own port 3102, own build dir .next-e2e-google) so it can run beside `pnpm dev`.
 * Every value below is set explicitly and wins over .env.local (load-env never overrides a set key).
 */
if (FAKE_GOOGLE_CLIENT_ID !== "000000000000-clipcarte2efake.apps.googleusercontent.com") {
  throw new Error("playwright.google.config: only the fake Google client id may be used here");
}

// DATABASE_URL etc. for the test process (seeding and cleanup helpers).
loadEnvFile();

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: BASE,
    extraHTTPHeaders: { Origin: BASE },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
  },
  projects: [{ name: "google-ui", testMatch: /google\/.*\.spec\.ts/ }],
  webServer: {
    command: `pnpm exec next build && pnpm exec next start --port ${PORT}`,
    url: `${BASE}/api/health`,
    reuseExistingServer: false,
    timeout: 600_000,
    env: {
      CLIPCART_NEXT_DIST_DIR: ".next-e2e-google",
      GOOGLE_CLIENT_ID: FAKE_GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: FAKE_GOOGLE_CLIENT_SECRET,
      BETTER_AUTH_URL: BASE,
      PORT: String(PORT),
      NODE_OPTIONS: `--require ${path.resolve(__dirname, "e2e/support/google-token-stub.cjs").split(path.sep).join("/")}`,
      H3_TOKEN_LOG: TOKEN_LOG,
    },
  },
});
