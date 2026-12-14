import { defineConfig, devices } from "@playwright/test";

/**
 * Records the demo video against the LIVE site (e2e/demo-live/record.demo.ts). No local server, no database.
 * Runs on GitHub only: .github/workflows/demo-video.yml.
 */
export default defineConfig({
  testDir: "./e2e/demo-live",
  testMatch: /\.demo\.ts$/,
  timeout: 10 * 60_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: process.env.DEMO_BASE_URL ?? "https://clipcart-murex.vercel.app", ...devices["Desktop Chrome"] },
});
