import { defineConfig, devices } from "@playwright/test";
import { MODAL_BASE as BASE, MODAL_PORT as PORT, WAKE_TOKEN, WAKE_URL } from "./e2e/support/modal-env";
import { loadEnvFile } from "./src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "./e2e/support/run-id";

/**
 * Modal-mode API tests (e2e/modal): the web app runs with WORKER_MODE=modal against a FAKE wake server on
 * loopback. Never a real Modal URL, never a Modal call. Run: pnpm --filter web test:e2e:modal
 *
 * Its own Next dev server (own port, own build dir) so it can run beside `pnpm dev`. Every value below is set
 * explicitly and wins over .env.local (load-env never overrides a key that is already set).
 */
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(WAKE_URL).hostname)) {
  throw new Error("playwright.modal.config: the wake URL must be loopback (a fake server), never Modal");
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
  use: { baseURL: BASE, extraHTTPHeaders: { Origin: BASE } },
  projects: [
    { name: "modal-api", testMatch: /modal\/(?!ui-)[^/]*\.spec\.ts/ },
    // M4 LoRA UI with LORA_ENABLED (fake wake, seeded DB rows; never a real training).
    {
      name: "modal-ui",
      testMatch: /modal\/ui-.*\.spec\.ts/,
      timeout: 120_000,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: {
    command: `pnpm exec next dev --port ${PORT}`,
    url: `${BASE}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      CLIPCART_NEXT_DIST_DIR: ".next-e2e-modal",
      WORKER_MODE: "modal",
      MODAL_WAKE_URL: WAKE_URL,
      MODAL_WAKE_TOKEN: WAKE_TOKEN,
      BETTER_AUTH_URL: BASE,
      GENERATION_ENABLED: "true",
      // Set explicitly (never the .env.local value): the specs rely on a budget no seeded spend reaches.
      DAILY_BUDGET_USD: "1000",
      // M4: LoRA training and the LoRA methods are on in this server only (the fake wake stands in for Modal).
      LORA_ENABLED: "true",
      PORT: String(PORT),
    },
  },
});
