import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import { loadEnvFile } from "./src/server/load-env";
import { assertEnv, parseGoogleEnv } from "./src/server/env";
import { parseModalEnv } from "./src/server/modal-env";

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
  // Security headers on every page and API response. No script-src rule (Next.js inline scripts would need
  // nonces); the CSP only forbids framing (clickjacking on the account page), <base> and plugins.
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      // Files in public/ get `max-age=0` by default, so every visit re-downloads the sample faces and
      // bench thumbnails. They change rarely and keep their names, so a day in the browser (and a
      // week of serve-stale) is safe. /_next/static is already immutable and is left to Next.js.
      ...["/samples/:path*", "/bench/:path*", "/og.png"].map((source) => ({ source, headers: [PUBLIC_FILE_CACHE] })),
    ];
  },
};

const PUBLIC_FILE_CACHE = { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" };

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
  // Browsers ignore it over plain http (local dev), so it only acts on the https deployment.
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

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
    // The Modal worker values, with the runtime rules: a production build (VERCEL_ENV=production) in modal mode
    // (the default) without them would build fine and then answer 500 everywhere. Failing here keeps Vercel from
    // promoting it, so the previous deployment keeps serving. Names only, never values.
    const badModal = parseModalEnv(process.env);
    if (badModal.length) {
      throw new Error(
        `Modal worker env is missing or invalid: ${badModal.join(", ")}. A production build in WORKER_MODE=modal needs MODAL_WAKE_URL, MODAL_WAKE_TOKEN, MODAL_PROXY_TOKEN_ID and MODAL_PROXY_TOKEN_SECRET (docs/runbooks/modal-environments.md).`,
      );
    }
  }
  return nextConfig;
}
