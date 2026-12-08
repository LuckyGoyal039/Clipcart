import path from "node:path";
import { fileURLToPath } from "node:url";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

// Same guard as .storybook/main.ts: component tests never need (or read) secrets.
process.env.CLIPCART_STORYBOOK = "1";
process.env.CLIPCART_ENV_FILE = path.join(here, ".storybook", ".no-env");

// A fresh object per project: Vitest writes the instance names into it.
const browser = () => ({
  enabled: true,
  headless: true,
  provider: playwright({}),
  instances: [{ browser: "chromium" as const }],
});

export default defineConfig({
  resolve: { alias: { "@": path.join(here, "src") } },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "unit", environment: "node", include: ["src/**/*.test.ts"] },
      },
      {
        extends: true,
        plugins: [storybookTest({ configDir: path.join(here, ".storybook") })],
        test: { name: "sb", browser: browser() },
      },
      {
        extends: true,
        // Every story again with the toolbar theme set to dark: play tests and axe run in both themes.
        plugins: [storybookTest({ configDir: path.join(here, ".storybook"), initialGlobals: { theme: "dark" } })],
        test: { name: "sb-dark", browser: browser() },
      },
    ],
  },
});
