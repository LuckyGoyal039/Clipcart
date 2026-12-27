import { defineConfig, devices } from "@playwright/test";
import { loadEnvFile } from "./src/server/load-env";
// One E2E_RUN_ID for the whole run: set here, before the workers start (e2e/support/run-id.ts).
import "./e2e/support/run-id";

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
    // The video hardening API specs (adopted from the hostile V2 round) run with the API suite.
    // V4: the hostile talking-video API round (hostile-v4/api-*) runs here too; it needs no worker.
    // Long story: the hostile round's API and pure-rule specs (hostile-lv/api-*) run here too; no worker.
    { name: "api", testMatch: [/api\/.*\.spec\.ts/, /videos-hardening[\/]api-.*\.spec\.ts$/, /hostile-v4[\/]api-.*\.spec\.ts$/, /hostile-lv[\/]api-.*\.spec\.ts$/] },
    // Public leaderboard (no login). Order: empty state -> seed throwaway runs -> parallel specs -> cleanup.
    // Needs a server with CLIPCART_BENCH_CACHE_SECONDS=0 (runs are seeded seconds before the checks):
    //   pnpm --filter web test:e2e:leaderboard (see the script) against a production build.
    { name: "leaderboard-empty", testMatch: /leaderboard[\/]empty\.spec\.ts$/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "leaderboard-seed", testMatch: /leaderboard[\/]seed\.setup\.ts$/, dependencies: ["leaderboard-empty"], teardown: "leaderboard-cleanup" },
    { name: "leaderboard-cleanup", testMatch: /leaderboard[\/]cleanup\.teardown\.ts$/ },
    {
      name: "leaderboard",
      testMatch: /leaderboard[\/](page|api)\.spec\.ts$/,
      dependencies: ["leaderboard-seed"],
      fullyParallel: true,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    // Fast gate (run before the slow suites): the roles and native controls the e2e suites rely on. No worker needed.
    { name: "contract", testMatch: /e2e[\/]ui-contract\.spec\.ts$/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "e2e", testMatch: /e2e[\/](quick-flow|theme|options-ui|photo-analysis|how-it-works)\.spec\.ts$/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Needs the CPU analyzer running for test users:
    //   clipcart-local-worker --types analyze_photos --user-email-like "e2e-%@test.clipcart.local" (ai_worker/local_gpu/README.md)
    {
      name: "analysis",
      testMatch: /(analysis-real|photos[\/]ui-real)\.spec\.ts$/,
      timeout: 240_000,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    // Photo-analysis API contract in depth (edge cases from the hostile test round). No worker needed.
    { name: "photos-contract", testMatch: /photos[\/]contract(-more)?\.spec\.ts$/, timeout: 240_000 },
    // Photo-analysis UI states, flows and polling in both themes. No worker needed (fake analyzer).
    {
      name: "photos-ui",
      testMatch: /photos[\/]ui-(states|flows|polling)\.spec\.ts$/,
      timeout: 120_000,
      expect: { timeout: 20_000 },
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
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
    { name: "google-off", testMatch: /google-off[\/].*\.spec\.ts$/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Real CPU analyzer, one job at a time: the tests start `clipcart-local-worker --once --job-id` themselves.
    // Do not run it while a long-running analyzer takes e2e-* jobs.
    { name: "analysis-once", testMatch: /photos[\/]contract-real\.spec\.ts$/, timeout: 240_000 },
    // Video (V2) with the REAL placeholder worker: each test runs `clipcart-local-worker --once --job-id` itself
    // (Ken Burns engine, CPU only, no GPU lock). Needs ffmpeg and %LOCALAPPDATA%/clipcart/venv-gpu-v2 (an editable
    // install of this checkout; override with CLIPCART_E2E_VENV). Not under e2e/api/, so test:e2e never needs ffmpeg.
    // V4: talking-real.spec.ts runs the talking worker with the CPU placeholders (tones + audiopulse) in venv-v4.
    { name: "videos-real", testMatch: /videos[\/](worker|talking)-real\.spec\.ts$/, timeout: 300_000 },
    // TEST ONLY, costs a few cents: LTX on Modal through the local worker. Skips unless CLIPCART_REAL_MODELS=1.
    { name: "videos-real-modal", testMatch: /videos[\/]worker-real-modal\.spec\.ts$/, timeout: 900_000 },
    // Video UI with the same real worker, in branded Edge: Playwright's bundled Chromium cannot play H.264.
    {
      name: "videos-ui",
      testMatch: [/videos[\/]ui-.*\.spec\.ts$/, /videos-hardening[\/]ui-.*\.spec\.ts$/],
      timeout: 300_000,
      expect: { timeout: 20_000 },
      use: { ...devices["Desktop Chrome"], channel: "msedge", viewport: { width: 1440, height: 900 } },
    },
    // The real worker under attack (adopted from the hostile V2 round): a slow-ffmpeg shim, kills mid-encode, odd sources,
    // ffmpeg missing, the deadline, cancel races. CPU only, about 20 min. Run with --workers=1.
    { name: "videos-hardening", testMatch: /videos-hardening[\/]worker-.*\.spec\.ts$/, timeout: 300_000 },
    // Hostile V3 round (video controls), adopted: pure functions and the API (no worker; jobs are parked), and the UI
    // in Chromium with mocked capabilities. Both run on GitHub Actions (e2e.yml). Precondition: no pre-V3 video worker
    // online (its heartbeat narrows the capabilities).
    { name: "hostile-v3", testMatch: /hostile-v3[\/](unit|api)-.*\.spec\.ts$/, timeout: 300_000 },
    {
      name: "hostile-v3-ui",
      testMatch: /hostile-v3[\/]ui-.*\.spec\.ts$/,
      timeout: 180_000,
      expect: { timeout: 20_000 },
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
    // ...and its real-worker attacks (`clipcart-local-worker --once --job-id`, venv-gpu-v3 and the pre-V3 venv-gpu-v2):
    // local only, never on CI.
    { name: "hostile-v3-worker", testMatch: /hostile-v3[\/]worker-.*\.spec\.ts$/, timeout: 300_000 },
    // Videos switched off: needs a server started WITHOUT VIDEO_ENABLED (unset = off). Branded Edge.
    {
      name: "videos-off",
      testMatch: /videos-hardening[\/]off-.*\.spec\.ts$/,
      timeout: 180_000,
      use: { ...devices["Desktop Chrome"], channel: "msedge", viewport: { width: 1280, height: 800 } },
    },
    // PAID, opt-in (E2E_MODAL_REAL=1, skips otherwise): the whole flow on the Modal DEV deployment (photo check on
    // the CPU pool, image on the L4). Spend capped by E2E_MAX_SPEND_USD (default 0.50). docs/runbooks/modal-environments.md
    { name: "modal-real", testMatch: /modal-real[\/].*\.spec\.ts$/, timeout: 900_000, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Talking videos (V4), adopted from the hostile round. talking-ui runs on CI (Chromium; needs TALKING_ENABLED=true and
    // no worker: its one playback test skips unless CLIPCART_E2E_WORKER=1 in branded Edge on a laptop).
    {
      name: "talking-ui",
      testMatch: /hostile-v4[\/]ui-.*\.spec\.ts$/,
      timeout: 300_000,
      expect: { timeout: 20_000 },
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
    // Laptop only: the real talking worker under attack (venv-v4, tones + audiopulse, idle priority). --workers=1.
    { name: "talking-worker", testMatch: /hostile-v4[\/]worker-.*\.spec\.ts$/, timeout: 300_000 },
    // Laptop only: a server started with TALKING_ENABLED unset (VIDEO_ENABLED and GENERATION_ENABLED on).
    { name: "talking-off", testMatch: /hostile-v4[\/]off-.*\.spec\.ts$/, timeout: 180_000 },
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
