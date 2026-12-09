import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineMain } from "@storybook/nextjs-vite/node";
import tailwindcss from "@tailwindcss/vite";

const here = path.dirname(fileURLToPath(import.meta.url));

// Storybook renders components only: it must start with no secrets. next.config.ts skips
// assertEnv() when CLIPCART_STORYBOOK=1, and the env file below does not exist on purpose, so
// loadEnvFile() reads nothing (not even a local .env.local).
process.env.CLIPCART_STORYBOOK = "1";
process.env.CLIPCART_ENV_FILE = path.join(here, ".no-env");

export default defineMain({
  framework: { name: "@storybook/nextjs-vite", options: {} },
  stories: [
    "../src/components/ds/**/*.stories.tsx",
    "../src/components/leaderboard/**/*.stories.tsx",
    "../src/components/*.stories.tsx",
    "../src/components/video/**/*.stories.tsx",
  ],
  addons: ["@storybook/addon-docs", "@storybook/addon-a11y", "@storybook/addon-vitest", "@storybook/addon-themes"],
  core: { disableTelemetry: true },
  async viteFinal(config) {
    config.plugins = [...(config.plugins ?? []), tailwindcss()];
    // pnpm keeps packages in <repo>/node_modules/.pnpm; let Vite serve files from there.
    config.server = { ...config.server, fs: { ...config.server?.fs, allow: [path.resolve(here, "../../..")] } };
    // Pre-bundle the component deps up front; discovering them mid-run makes Vite reload and the
    // first test run flaky.
    config.optimizeDeps = {
      ...config.optimizeDeps,
      include: [...(config.optimizeDeps?.include ?? []), "radix-ui", "class-variance-authority", "sonner", "lucide-react", "clsx", "tailwind-merge"],
    };
    return config;
  },
});
