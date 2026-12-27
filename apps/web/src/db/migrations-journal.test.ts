/**
 * Guards the drizzle journal against the ordering trap (docs/02-system-design.md §3, "Migration order"):
 * the migrator ignores `idx` and applies an entry only when its `when` is greater than the newest
 * created_at in drizzle.__drizzle_migrations. An entry dated before a migration a DB already applied
 * is skipped on that DB forever, silently.
 * (Merged from dev's V2 version, which guarded 0007_videos, and lora-training's, which guards 0009_loras.)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const journal = JSON.parse(fs.readFileSync(path.join(dir, "meta", "_journal.json"), "utf8")) as {
  entries: { idx: number; when: number; tag: string }[];
};

/** `when` of 0007_videos, the newest entry the dev DB had applied before 0008_talking_videos (checked 2026-12-09; it also applied the old 0006_loras, 1796729808587). */
const DEV_DB_LAST_APPLIED = 1796796472859;
/**
 * `when` values applied on the dev DB or already in dev: the old 0006_loras (applied on dev, replaced by
 * 0009_loras), 0007_videos and V4's 0008_talking_videos. Cloud-first's 0010_* (1796850000000) comes after 0009.
 */
const BEFORE_0009 = { "0006_loras (old)": 1796729808587, "0007_videos": 1796796472859, "0008_talking_videos": 1796810000000 };
const CLOUD_FIRST_0010 = 1796850000000;

const snapshotOf = (tag: string) =>
  JSON.parse(fs.readFileSync(path.join(dir, "meta", `${tag.slice(0, 4)}_snapshot.json`), "utf8")) as { id: string; prevId: string };

describe("migrations journal", () => {
  it("has strictly increasing `when` and idx values", () => {
    for (let i = 1; i < journal.entries.length; i++) {
      expect(journal.entries[i].when, journal.entries[i].tag).toBeGreaterThan(journal.entries[i - 1].when);
      expect(journal.entries[i].idx, journal.entries[i].tag).toBeGreaterThan(journal.entries[i - 1].idx);
    }
  });

  it("ends after the newest migration the dev DB has applied", () => {
    expect(journal.entries.at(-1)!.when).toBeGreaterThan(DEV_DB_LAST_APPLIED);
  });

  it("dates 0009_loras after every migration the dev DB applied or dev holds, and before cloud-first's 0010", () => {
    const loras = journal.entries.find((e) => e.tag === "0009_loras");
    expect(loras).toEqual(expect.objectContaining({ idx: 9, when: 1796840000000 }));
    for (const [name, when] of Object.entries(BEFORE_0009)) expect(loras!.when, name).toBeGreaterThan(when);
    expect(loras!.when).toBeLessThan(CLOUD_FIRST_0010);
  });

  it("has unique tags and no 0006_ (the old loras number)", () => {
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

  it("keeps the share-links migration's reserved slot (0014, after 0010-0013)", () => {
    const share = journal.entries.find((e) => e.tag === "0014_share_links");
    expect(share).toEqual(expect.objectContaining({ idx: 14, when: 1796890000000 }));
    expect(share!.when).toBeGreaterThan(CLOUD_FIRST_0010);
  });

  it("keeps the face match migration's reserved `when` (0016, after cloud-first's 0010)", () => {
    const fm = journal.entries.find((e) => e.tag === "0016_face_compare");
    expect(fm).toMatchObject({ idx: 16, when: 1796910000000 });
    expect(fm!.when).toBeGreaterThan(CLOUD_FIRST_0010);
    // Expand only and idempotent: a new table and a wider jobs_type_check, nothing dropped for good.
    const body = fs.readFileSync(path.join(dir, "0016_face_compare.sql"), "utf8");
    expect(body).toContain('CREATE TABLE IF NOT EXISTS "face_compares"');
    expect(body).toContain('DROP CONSTRAINT IF EXISTS "jobs_type_check"');
    expect(body).toContain("'face_compare'");
  });

  it("keeps the photo packs migration's reserved slot (0018) and only adds nullable columns", () => {
    const packs = journal.entries.find((e) => e.tag === "0018_photo_packs");
    expect(packs).toEqual(expect.objectContaining({ idx: 18, when: 1796930000000 }));
    expect(packs!.when).toBeGreaterThan(CLOUD_FIRST_0010);
    const body = fs.readFileSync(path.join(dir, "0018_photo_packs.sql"), "utf8");
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "pack_id" uuid');
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "pack_name" text');
    expect(body).not.toMatch(/NOT NULL|DROP/);
  });

  it("keeps the long-story migration's reserved slot (0020) and only widens story CHECKs + adds one nullable column", () => {
    const ls = journal.entries.find((e) => e.tag === "0020_long_story");
    expect(ls).toEqual(expect.objectContaining({ idx: 20, when: 1796950000000 }));
    expect(ls!.when).toBeGreaterThan(journal.entries.find((e) => e.tag === "0019_guest_users")!.when);
    const body = fs.readFileSync(path.join(dir, "0020_long_story.sql"), "utf8");
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "coherency" jsonb;');
    expect(body).toContain(`("videos"."kind" = 'story' AND char_length("videos"."prompt") BETWEEN 0 AND 2500)`);
    expect(body).toContain(`("videos"."kind" = 'story' AND "videos"."duration_s" BETWEEN 2 AND 180)`);
    // Animate and talking branches unchanged (0017's text).
    expect(body).toContain(`("videos"."kind" = 'animate' AND char_length("videos"."prompt") BETWEEN 1 AND 500)`);
    expect(body).toContain(`("videos"."kind" = 'talking' AND "videos"."duration_s" BETWEEN 1 AND 180)`);
    expect(body).not.toMatch(/NOT NULL|DROP COLUMN|DROP TABLE/);
    // Every DROP CONSTRAINT is paired with an ADD of the same name.
    for (const m of body.matchAll(/DROP CONSTRAINT IF EXISTS "([a-z_]+)"/g)) expect(body).toContain(`ADD CONSTRAINT "${m[1]}"`);
  });

  it("keeps the story-script migration's reserved slot (0021): two DROP NOT NULLs and wider CHECKs, every old branch kept", () => {
    const sv = journal.entries.find((e) => e.tag === "0021_script_videos");
    expect(sv).toEqual(expect.objectContaining({ idx: 21, when: 1796960000000 }));
    expect(sv!.when).toBeGreaterThan(journal.entries.find((e) => e.tag === "0020_long_story")!.when);
    const body = fs.readFileSync(path.join(dir, "0021_script_videos.sql"), "utf8");
    expect(body).toContain('ALTER TABLE "videos" ALTER COLUMN "character_id" DROP NOT NULL;');
    expect(body).toContain('ALTER TABLE "videos" ALTER COLUMN "source_storage_key" DROP NOT NULL;');
    expect(body).toContain(`("videos"."kind" = 'script' AND char_length("videos"."prompt") BETWEEN 1 AND 30000)`);
    expect(body).toContain(`("videos"."kind" = 'script' AND "videos"."duration_s" BETWEEN 2 AND 720)`);
    expect(body).toContain(`("videos"."kind" = 'script' AND "videos"."audio_duration_ms" BETWEEN 1 AND 720000)`);
    expect(body).toContain(`("videos"."kind" = 'script' AND "videos"."size_bytes" BETWEEN 1 AND 209715200)`);
    expect(body).toContain(`"videos"."kind" IN ('animate','talking','story','script')`);
    expect(body).toContain(`"videos"."kind" = 'script' OR ("videos"."character_id" IS NOT NULL AND "videos"."source_storage_key" IS NOT NULL)`);
    // 0020's animate / talking / story branches unchanged.
    expect(body).toContain(`("videos"."kind" = 'story' AND char_length("videos"."prompt") BETWEEN 0 AND 2500)`);
    expect(body).toContain(`("videos"."kind" = 'story' AND "videos"."duration_s" BETWEEN 2 AND 180)`);
    expect(body).toContain(`("videos"."kind" <> 'script' AND "videos"."size_bytes" BETWEEN 1 AND 52428800)`);
    expect(body).not.toMatch(/SET NOT NULL|DROP COLUMN|DROP TABLE/);
    for (const m of body.matchAll(/DROP CONSTRAINT IF EXISTS "([a-z_]+)"/g)) expect(body).toContain(`ADD CONSTRAINT "${m[1]}"`);
    // The snapshot says the same: both columns nullable, the new CHECK present.
    const snap = JSON.parse(fs.readFileSync(path.join(dir, "meta", "0021_snapshot.json"), "utf8"));
    const v = snap.tables["public.videos"];
    expect(v.columns.character_id.notNull).toBe(false);
    expect(v.columns.source_storage_key.notNull).toBe(false);
    expect(v.checkConstraints.videos_character_required_check).toBeDefined();
  });

  it("has a .sql file and a snapshot for every tag", () => {
    for (const e of journal.entries) {
      expect(fs.existsSync(path.join(dir, `${e.tag}.sql`)), e.tag).toBe(true);
      expect(fs.existsSync(path.join(dir, "meta", `${e.tag.slice(0, 4)}_snapshot.json`)), e.tag).toBe(true);
    }
  });

  it("chains every snapshot on the one before it in journal order (0009 on 0008)", () => {
    let prev = "00000000-0000-0000-0000-000000000000";
    for (const e of journal.entries) {
      const snap = snapshotOf(e.tag);
      expect(snap.prevId, e.tag).toBe(prev);
      prev = snap.id;
    }
    expect(snapshotOf("0009_loras").prevId).toBe(snapshotOf("0008_talking_videos").id);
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
