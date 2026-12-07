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
    { name: "e2e", testMatch: /e2e[\/](quick-flow|theme|photo-analysis)\.spec\.ts$/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Needs the CPU analyzer: clipcart-local-worker --types analyze_photos (see python/local_gpu/README.md).
    { name: "analysis", testMatch: /analysis-real\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Needs the GPU worker running; waits up to 12 min for the image.
    { name: "full", testMatch: /full-flow\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Records the product demo video (needs the GPU worker). Run: pnpm --filter web demo:record
    { name: "demo", testMatch: /demo\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    command: "pnpm dev",
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: true,
    timeout: 120_000,
    // Test users (e2e-*@test.clipcart.local) may generate even when ALLOWED_EMAILS is set.
    env: { CLIPCART_EXTRA_ALLOWED_EMAILS: "@test.clipcart.local" },
  },
});
