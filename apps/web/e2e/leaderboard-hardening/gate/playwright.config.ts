import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { loadEnvFile } from "../../../src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "../../support/run-id";

// Hostile tester 1 (privacy + data gate) for the public leaderboard. Server: http://localhost:3001
// (production build, CLIPCART_BENCH_CACHE_SECONDS=0). Secrets: CLIPCART_ENV_FILE (DATABASE_URL only).
loadEnvFile();

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3001";
const desktop = { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } };

export default defineConfig({
  testDir: __dirname,
  outputDir: path.join(__dirname, "test-results", "out"),
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: BASE_URL, trace: "off", screenshot: "off" },
  projects: [
    { name: "h1-unit", testMatch: /h1-unit\.spec\.ts$/ },
    { name: "h1-seed", testMatch: /h1\.setup\.ts$/, teardown: "h1-cleanup" },
    { name: "h1-cleanup", testMatch: /h1\.teardown\.ts$/ },
    { name: "h1-live", testMatch: /h1-(api|page|db)\.spec\.ts$/, dependencies: ["h1-seed"], use: desktop },
  ],
});
