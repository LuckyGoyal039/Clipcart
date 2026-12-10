import { defineConfig, devices } from "@playwright/test";
import { loadEnvFile } from "../../../src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "../../support/run-id";

// Hostile tester 3 (UI + accessibility of /leaderboard). Shared prod server on :3001, cache off.
// Run in two steps (the empty state must be checked before our seed exists):
//   pnpm exec playwright test --config e2e/leaderboard-hardening/ui/playwright.config.ts --project h3-empty
//   pnpm exec playwright test --config e2e/leaderboard-hardening/ui/playwright.config.ts --project h3
loadEnvFile();
const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3001";
const desktop = { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } };

export default defineConfig({
  testDir: ".",
  outputDir: "../../../test-results/leaderboard-hardening-ui",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 2,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: BASE_URL, trace: "retain-on-failure", screenshot: "only-on-failure", extraHTTPHeaders: { Origin: BASE_URL } },
  projects: [
    { name: "h3-empty", testMatch: /h3-empty\.spec\.ts$/, use: desktop },
    { name: "h3-seed", testMatch: /h3\.setup\.ts$/, teardown: "h3-cleanup" },
    { name: "h3-cleanup", testMatch: /h3\.teardown\.ts$/ },
    { name: "h3", testMatch: /h3-(page|a11y|responsive|nav|states)\.spec\.ts$/, dependencies: ["h3-seed"], fullyParallel: true, use: desktop },
  ],
});
