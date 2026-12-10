import { defineConfig } from "@playwright/test";
import { loadEnvFile } from "../../../src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "../../support/run-id";

// Hostile tester 2: public leaderboard API contract + caching. Runs against the shared prod server on :3001
// (CLIPCART_BENCH_CACHE_SECONDS=0). No webServer: the server is never started or restarted from here.
loadEnvFile();

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3001";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: "../../../test-results/leaderboard-hardening-contract",
  use: { baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } },
});
