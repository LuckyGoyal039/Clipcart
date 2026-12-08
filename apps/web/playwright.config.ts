import { defineConfig, devices } from "@playwright/test";
import { loadEnvFile } from "./src/server/load-env";

// Secrets come from CLIPCART_ENV_FILE or <repo root>/.env.local (used by the cleanup helpers).
loadEnvFile();

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    extraHTTPHeaders: { Origin: BASE_URL },
  },
  projects: [
    { name: "api", testMatch: /api\/.*\.spec\.ts/ },
    { name: "e2e", testMatch: /(quick-flow|theme|options-ui)\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Extra UI tests for generation options (adopted from the hostile round; ~20 min, no worker needed).
    {
      name: "e2e-extra",
      testMatch: /extra\/ui-.*\.spec\.ts/,
      timeout: 120_000,
      expect: { timeout: 20_000 },
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    // Google sign-in with no Google keys: nothing Google-shaped works or shows (adopted from the hostile round).
    // The server must have GOOGLE_CLIENT_ID/SECRET unset. Run: pnpm --filter web test:e2e:google-off
    { name: "google-off", testMatch: /google-off\/.*\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Needs the GPU worker running; waits up to 12 min for the image.
    { name: "full", testMatch: /full-(flow|multi)\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Records the product demo video (needs the GPU worker). Run: pnpm --filter web demo:record
    { name: "demo", testMatch: /demo\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    command: "pnpm dev",
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
