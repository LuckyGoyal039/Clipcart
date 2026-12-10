/**
 * Guards the drizzle journal against the trap in docs/02-system-design.md §14 (migration note):
 * the migrator ignores `idx` and applies an entry only when its `when` is greater than the newest
 * row in drizzle.__drizzle_migrations. The dev DB already applied the parked lora branch's
 * 0006_loras (when = 1796729808587), so every new entry must sort after it.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const journal = JSON.parse(fs.readFileSync(path.join(dir, "meta", "_journal.json"), "utf8")) as {
  entries: { idx: number; when: number; tag: string }[];
};

/** `when` of 0007_videos, the newest entry the dev DB had applied before 0008_talking_videos (checked 2026-12-09). */
const DEV_DB_LAST_APPLIED = 1796796472859;

describe("migrations journal", () => {
  it("has strictly increasing `when` values", () => {
    const whens = journal.entries.map((e) => e.when);
    for (let i = 1; i < whens.length; i++) expect(whens[i]).toBeGreaterThan(whens[i - 1]);
  });

  it("ends after the newest migration the dev DB has applied", () => {
    expect(journal.entries.at(-1)!.when).toBeGreaterThan(DEV_DB_LAST_APPLIED);
  });

  it("has unique tags and leaves 0006_ to the unmerged loras migration", () => {
    const tags = journal.entries.map((e) => e.tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags.filter((t) => t.startsWith("0006_"))).toEqual([]);
  });

  it("keeps the talking migration's hand-set `when` (V4)", () => {
    const talking = journal.entries.find((e) => e.tag.endsWith("_talking_videos"));
    expect(talking).toMatchObject({ idx: 8, tag: "0008_talking_videos", when: 1796810000000 });
    expect(talking!.when).toBeGreaterThan(1796800000000); // after V3's reserved slot
    const snap = (n: string) => JSON.parse(fs.readFileSync(path.join(dir, "meta", `${n}_snapshot.json`), "utf8"));
    expect(snap("0008").prevId).toBe(snap("0007").id);
  });

  it("has a .sql file and a snapshot for every tag", () => {
    for (const e of journal.entries) {
      expect(fs.existsSync(path.join(dir, `${e.tag}.sql`)), e.tag).toBe(true);
      const num = e.tag.slice(0, 4);
      expect(fs.existsSync(path.join(dir, "meta", `${num}_snapshot.json`)), num).toBe(true);
    }
  });
});
