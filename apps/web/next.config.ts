import type { NextConfig } from "next";
import { loadEnvFile } from "./src/server/load-env";
import { assertEnv } from "./src/server/env";

// Load secrets from CLIPCART_ENV_FILE or <repo root>/.env.local, then refuse to boot if any is missing.
loadEnvFile();
assertEnv();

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

export default nextConfig;
