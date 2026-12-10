import { defineConfig, devices } from "@playwright/test";
import { loadEnvFile } from "../../src/server/load-env";

/**
 * Hostile round for cloud-first (PR #33). Port 3000, own build dir, FAKE wake on loopback (never Modal: the
 * .env.local wake URL is overridden here). Budgets: daily open, MONTHLY CLOSED (0), so every capacity check
 * must say "paused_budget / monthly" and nothing can be queued. Run:
 *   CLIPCART_ENV_FILE=... pnpm exec playwright test -c e2e/hostile-cf/playwright.config.ts --workers=2
 */
loadEnvFile();
export const HCF_BASE = "http://localhost:3000";
export const HCF_WAKE_URL = "http://127.0.0.1:3198/wake";

export default defineConfig({
  testDir: ".",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 2,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: HCF_BASE, extraHTTPHeaders: { Origin: HCF_BASE }, ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
  webServer: {
    command: "pnpm exec next dev --port 3000",
    cwd: "../..",
    url: `${HCF_BASE}/api/health`,
    reuseExistingServer: false,
    timeout: 300_000,
    env: {
      CLIPCART_NEXT_DIST_DIR: ".next-hcf",
      WORKER_MODE: "modal",
      MODAL_WAKE_URL: HCF_WAKE_URL,
      MODAL_WAKE_TOKEN: "hcf-fake-wake-token-0123456789abcdefghijk",
      MODAL_PROXY_TOKEN_ID: "",
      MODAL_PROXY_TOKEN_SECRET: "",
      BETTER_AUTH_URL: HCF_BASE,
      GENERATION_ENABLED: "true",
      VIDEO_ENABLED: "true",
      LORA_ENABLED: "true",
      DAILY_BUDGET_USD: "1000",
      MONTHLY_BUDGET_USD: "0",
      PORT: "3000",
    },
  },
});
