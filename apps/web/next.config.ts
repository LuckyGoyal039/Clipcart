import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import { loadEnvFile } from "./src/server/load-env";
import { assertEnv, parseGoogleEnv } from "./src/server/env";

const nextConfig: NextConfig = {
  // A separate build dir lets the modal-mode Playwright server run beside `pnpm dev` (e2e/modal).
  distDir: process.env.CLIPCART_NEXT_DIST_DIR || ".next",
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  poweredByHeader: false,
  devIndicators: false,
};

export default function config(phase: string): NextConfig {
  // Load secrets from CLIPCART_ENV_FILE or <repo root>/.env.local.
  loadEnvFile();
  // Refuse to start (dev / next start) when a secret is missing. Not during `next build`:
  // build machines such as Vercel have no runtime secrets; env() still throws on first use.
  // Storybook and its Vitest runner load this config too; they render components only and set
  // CLIPCART_STORYBOOK=1 (with a missing env file) so no secret is needed or read.
  if (phase !== PHASE_PRODUCTION_BUILD && process.env.CLIPCART_STORYBOOK !== "1") assertEnv();
  // Google sign-in is optional, but half of it set is a mistake: fail the build early (names only, no values).
  if (phase === PHASE_PRODUCTION_BUILD) {
    const bad = parseGoogleEnv(process.env);
    if (bad.length) throw new Error(`Google sign-in env is half set or malformed: ${bad.join(", ")}. Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither.`);
  }
  return nextConfig;
}
