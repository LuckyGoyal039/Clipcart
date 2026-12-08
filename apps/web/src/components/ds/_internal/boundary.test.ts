/**
 * The ds import boundary (plan §1 decision 6: "An ESLint no-restricted-imports rule
 * stops ds/** from importing @/server, @/db, @/app, @/hooks or non-ds components").
 * Lints in-memory text as if it lived in src/components/ds (no file is written).
 */
import path from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const WEB = path.resolve(here, "../../../..");
const DS_FILE = path.join(WEB, "src/components/ds/badge/__boundary_probe__.tsx");
const NON_DS_FILE = path.join(WEB, "src/components/__boundary_probe__.tsx");

type Entry = { files?: string[]; ignores?: string[]; languageOptions?: { parser?: unknown }; rules?: Record<string, unknown> };

let eslint: ESLint;
let config: Entry[];
beforeAll(async () => {
  // The real eslint.config.mjs, cut down to what this rule needs: the TypeScript parser, the
  // global ignores and the ds block. Running every Next/React rule would take ~50 s.
  config = (await import(/* @vite-ignore */ path.join(WEB, "eslint.config.mjs"))).default as Entry[];
  const parsers = config.filter((c) => c.languageOptions?.parser).map((c) => ({ ...(c.files ? { files: c.files } : {}), languageOptions: c.languageOptions }));
  const ds = config.filter((c) => c.rules?.["no-restricted-imports"] && c.files?.some((f) => f.startsWith("src/components/ds")));
  expect(ds).toHaveLength(1);
  eslint = new ESLint({ cwd: WEB, overrideConfigFile: true, overrideConfig: [...parsers, ...ds] as never });
  await eslint.lintText("export const warm = 1;", { filePath: DS_FILE }); // load the parser once, here
}, 240_000);

async function restricted(code: string, filePath = DS_FILE) {
  const [r] = await eslint.lintText(code, { filePath });
  return r.messages.filter((m) => m.ruleId === "no-restricted-imports").map((m) => m.message);
}

describe("ds boundary: forbidden imports are errors", () => {
  const FORBIDDEN: [string, string][] = [
    ["@/server/env", 'import { env } from "@/server/env";\nexport const x = env;'],
    ["@/server (bare)", 'import * as s from "@/server";\nexport const x = s;'],
    ["@/db/schema", 'import { users } from "@/db/schema";\nexport const x = users;'],
    ["@/db deep path", 'import { y } from "@/db/a/b/c";\nexport const x = y;'],
    ["@/app page", 'import Page from "@/app/(app)/gallery/page";\nexport const x = Page;'],
    ["@/hooks/use-api", 'import { useApi } from "@/hooks/use-api";\nexport const x = useApi;'],
    ["@/components/ui/button (non-ds component)", 'import { Button } from "@/components/ui/button";\nexport const x = Button;'],
    ["@/components/composer (non-ds component)", 'import { Composer } from "@/components/composer";\nexport const x = Composer;'],
    ["type-only import of @/server", 'import type { Env } from "@/server/env";\nexport type X = Env;'],
    ["re-export from @/db", 'export { users } from "@/db/schema";'],
    ["export * from @/hooks", 'export * from "@/hooks/use-api";'],
  ];
  it.each(FORBIDDEN)("%s", async (_n, code) => {
    expect((await restricted(code)).length).toBeGreaterThan(0);
  }, 60_000);
});

describe("ds boundary: the same app code through a relative path (bypass attempts)", () => {
  const BYPASS: [string, string][] = [
    ["../../../server/env", 'import { env } from "../../../server/env";\nexport const x = env;'],
    ["../../../hooks/use-api", 'import { useApi } from "../../../hooks/use-api";\nexport const x = useApi;'],
    ["../../ui/button", 'import { Button } from "../../ui/button";\nexport const x = Button;'],
  ];
  it.each(BYPASS)("relative %s is also rejected", async (_n, code) => {
    expect((await restricted(code)).length).toBeGreaterThan(0);
  }, 60_000);
});

describe("ds boundary: allowed imports stay clean", () => {
  const OK: [string, string][] = [
    ["another ds component by alias", 'import { Button } from "@/components/ds/button/button";\nexport const x = Button;'],
    ["another ds component by relative path", 'import { Button } from "../button/button";\nexport const x = Button;'],
    ["@/lib/theme (ThemeToggle uses it)", 'import { setTheme } from "@/lib/theme";\nexport const x = setTheme;'],
    ["lucide-react", 'import { X } from "lucide-react";\nexport const x = X;'],
    ["token CSS by relative path (token pages)", 'import css from "../../../styles/tokens/semantic.css?raw";\nexport const x = css;'],
    ["src/lib by relative path", 'import { cn } from "../../../lib/cn";\nexport const x = cn;'],
  ];
  it.each(OK)("%s", async (_n, code) => {
    expect(await restricted(code)).toEqual([]);
  }, 60_000);

  it("the rule is scoped to ds: a non-ds component may import @/hooks", async () => {
    expect(await restricted('import { useApi } from "@/hooks/use-api";\nexport const x = useApi;', NON_DS_FILE)).toEqual([]);
  }, 60_000);

  it("storybook-static/ is ignored by lint", async () => {
    const ignores = config.filter((c) => c.ignores && !c.files && !c.rules).flatMap((c) => c.ignores!);
    expect(ignores).toContain("storybook-static/**");
  }, 60_000);
});
