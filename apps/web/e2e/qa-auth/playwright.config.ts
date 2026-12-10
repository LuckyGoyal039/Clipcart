import path from "node:path";
import { defineConfig } from "@playwright/test";
import { loadEnvFile } from "../../src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "../support/run-id";

// Hostile QA round 1: auth, security and the account (adopted as regression tests). API only, no worker (the
// generations are seeded straight into the database without a job). Users: e2e-qa1-*@test.clipcart.local, removed
// by exact email in afterAll. Run from apps/web: pnpm test:e2e:qa-auth (starts `pnpm dev` on :3000 if nothing runs).
loadEnvFile();

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

export default defineConfig({
  testDir: __dirname,
  testMatch: /.*\.spec\.ts$/,
  outputDir: path.join(__dirname, "..", "..", "test-results", "qa-auth"),
  timeout: 300_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL }, trace: "off" },
  webServer: {
    command: "pnpm dev",
    cwd: path.join(__dirname, "..", ".."),
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
