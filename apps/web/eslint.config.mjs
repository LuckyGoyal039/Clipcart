import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "storybook-static/**",
  ]),
  // Playwright fixtures call `use()`; it is not React's hook.
  {
    files: ["e2e/**/*.ts"],
    rules: { "react-hooks/rules-of-hooks": "off" },
  },
  // App code builds on the design system: the old hand-made UI kit is gone, and cn() lives in ds.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/components/ds/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@/components/ui", "@/components/ui/*"], message: "Use the design system (src/components/ds)." },
            { group: ["@/lib/cn"], message: "Use cn from @/components/ds/_internal/cn (it knows the token utilities)." },
          ],
        },
      ],
    },
  },
  // The design system (src/components/ds) stays app-agnostic: no server, db, routes, hooks or
  // non-ds components. Domain presets live in src/lib/ui-config.
  {
    files: ["src/components/ds/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/server", "@/server/*", "@/db", "@/db/*", "@/app", "@/app/*", "@/hooks", "@/hooks/*"],
              message: "Design-system components must not import app code.",
            },
            {
              regex: "^@/components/(?!ds/)",
              message: "Design-system components may only import other ds components.",
            },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
