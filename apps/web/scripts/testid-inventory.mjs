#!/usr/bin/env node
/**
 * Fast gate (FINAL-PLAN §5): every data-testid the app renders is listed in e2e/testids.snapshot.txt,
 * and `pnpm testids:check` fails when one disappears. Ids are collected from data-testid=, testId=,
 * inputTestId= and `testId: "…"` config entries under src/ (design-system stories excluded);
 * template parts such as `method-${m.id}` are normalised to `method-*`.
 *
 *   node scripts/testid-inventory.mjs           check against the snapshot (exit 1 when an id is missing)
 *   node scripts/testid-inventory.mjs --write   rewrite the snapshot (after a deliberate change)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = path.join(root, "e2e", "testids.snapshot.txt");
const PATTERN = /["']?(?:data-testid|testId|inputTestId)["']?\s*(?:=\s*\{?\s*|:\s*)(["'`])((?:(?!\1).)+)\1/g;
// testId={cond ? undefined : "nav-connect-google"}: string literals inside a testId expression.
const EXPR = /(?:data-testid|testId)=\{[^}]*?"([a-z][a-z0-9-]*)"/g;
// Ids a design-system component renders by default for the app (ThemeToggle's testId default).
const DS_DEFAULTS = ["theme-toggle"];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx?|mts)$/.test(e.name) && !/\.(stories|test)\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

export function collect() {
  const ids = new Set(DS_DEFAULTS);
  for (const file of walk(path.join(root, "src"))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    // The design system never invents ids (story ids are not app contracts).
    if (rel.startsWith("src/components/ds/")) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(PATTERN)) ids.add(m[2].replace(/\$\{[^}]*\}/g, "*"));
    for (const m of text.matchAll(EXPR)) ids.add(m[1]);
  }
  return [...ids].sort();
}

const now = collect();
if (process.argv.includes("--write")) {
  fs.writeFileSync(SNAPSHOT, `${now.join("\n")}\n`);
  console.log(`wrote ${now.length} test ids to ${path.relative(root, SNAPSHOT)}`);
} else {
  const want = fs.readFileSync(SNAPSHOT, "utf8").split(/\r?\n/).filter(Boolean);
  const have = new Set(now);
  const missing = want.filter((id) => !have.has(id));
  const added = now.filter((id) => !want.includes(id));
  if (added.length) console.log(`new test ids (run with --write to record them): ${added.join(", ")}`);
  if (missing.length) {
    console.error(`test ids missing from the app (e2e contracts): ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`testids:check ok (${want.length} ids)`);
}
