/**
 * Guards the drizzle journal against the ordering trap (docs/02-system-design.md, "Migration order"):
 * the migrator ignores `idx` and applies an entry only when its `when` is greater than the newest
 * created_at in drizzle.__drizzle_migrations. An entry dated before a migration a DB already applied
 * is skipped on that DB forever, silently.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const journal = JSON.parse(fs.readFileSync(path.join(dir, "meta", "_journal.json"), "utf8")) as {
  entries: { idx: number; when: number; tag: string }[];
};

/**
 * `when` values the shared dev DB has applied, or other open branches will bring: the old 0006_loras
 * (applied on dev, replaced by 0009_loras), 0007_videos (applied on dev) and 0008_talking (planned).
 */
const KNOWN_ELSEWHERE = { "0006_loras (old)": 1796729808587, "0007_videos": 1796796472859, "0008_talking": 1796810000000 };

describe("migrations journal", () => {
  it("has strictly increasing `when` and idx values", () => {
    for (let i = 1; i < journal.entries.length; i++) {
      expect(journal.entries[i].when, journal.entries[i].tag).toBeGreaterThan(journal.entries[i - 1].when);
      expect(journal.entries[i].idx, journal.entries[i].tag).toBeGreaterThan(journal.entries[i - 1].idx);
    }
  });

  it("dates 0009_loras after every migration the dev DB applied or another branch brings", () => {
    const loras = journal.entries.find((e) => e.tag === "0009_loras");
    expect(loras).toEqual(expect.objectContaining({ idx: 9, when: 1796840000000 }));
    for (const [name, when] of Object.entries(KNOWN_ELSEWHERE)) expect(loras!.when, name).toBeGreaterThan(when);
    expect(journal.entries.map((e) => e.tag)).not.toContain("0006_loras");
  });

  it("has unique tags, and a .sql file and a snapshot for every tag", () => {
    const tags = journal.entries.map((e) => e.tag);
    expect(new Set(tags).size).toBe(tags.length);
    for (const e of journal.entries) {
      expect(fs.existsSync(path.join(dir, `${e.tag}.sql`)), e.tag).toBe(true);
      expect(fs.existsSync(path.join(dir, "meta", `${e.tag.slice(0, 4)}_snapshot.json`)), e.tag).toBe(true);
    }
  });

  it("chains every snapshot on the one before it in journal order", () => {
    let prev = "00000000-0000-0000-0000-000000000000";
    for (const e of journal.entries) {
      const snap = JSON.parse(fs.readFileSync(path.join(dir, "meta", `${e.tag.slice(0, 4)}_snapshot.json`), "utf8")) as { id: string; prevId: string };
      expect(snap.prevId, e.tag).toBe(prev);
      prev = snap.id;
    }
  });

  it("keeps 0009_loras idempotent: every CREATE is IF NOT EXISTS and every ALTER / trigger is guarded", () => {
    const body = fs
      .readFileSync(path.join(dir, "0009_loras.sql"), "utf8")
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    for (const m of body.matchAll(/CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+(?!IF NOT EXISTS)/g)) throw new Error(`unguarded: ${m[0]}`);
    // Outside DO blocks there is no ALTER, UPDATE or CREATE TRIGGER at all.
    const outsideDo = body.replace(/DO \$\$[\s\S]*?END \$\$;/g, "");
    expect(outsideDo).not.toMatch(/\bALTER\b|\bUPDATE\b|CREATE\s+TRIGGER/);
  });
});
