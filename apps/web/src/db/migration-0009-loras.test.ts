/**
 * Proves 0009_loras is idempotent and that the real drizzle migrator applies it both on a fresh DB and on a DB
 * in the shared dev DB's state (0000-0005 and 0007_videos applied, old 0006_loras applied, loras table there).
 *
 * OPT-IN and destructive to its target: it drops and recreates the `public` and `drizzle` schemas. It runs only
 * when CLIPCART_MIGRATION_TEST_URL points at a throwaway local Postgres database whose name starts with
 * `clipcart_migtest` on localhost; anything else is refused. Never point it at the dev or prod DB.
 *
 *   initdb -D <scratch>/pg -U postgres -A trust && pg_ctl -D <scratch>/pg -o "-p 55439" start
 *   createdb -h 127.0.0.1 -p 55439 -U postgres clipcart_migtest
 *   CLIPCART_MIGRATION_TEST_URL=postgres://postgres@127.0.0.1:55439/clipcart_migtest pnpm vitest run --project=unit src/db/migration-0009-loras.test.ts
 *
 * pgvector is not needed: 0000 (CREATE EXTENSION vector) is replaced by a no-op and vector(512) columns by real[]
 * in a temp copy of the migrations; none of that touches the loras tables.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const URL_ = process.env.CLIPCART_MIGRATION_TEST_URL;
const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.join(here, "migrations");
const OLD_0006 = path.join(here, "migration-fixtures", "0006_loras.applied-on-dev.sql");
const WHEN_OLD_0006 = 1796729808587;
const WHEN_0007_VIDEOS = 1796796472859;
const WHEN_0009 = 1796840000000;

type Journal = { version: string; dialect: string; entries: { idx: number; when: number; tag: string; version: string; breakpoints: boolean }[] };

function assertThrowaway(url: string) {
  const u = new URL(url);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) throw new Error("refusing: CLIPCART_MIGRATION_TEST_URL must be a local Postgres");
  if (!u.pathname.slice(1).startsWith("clipcart_migtest")) throw new Error("refusing: the database name must start with clipcart_migtest");
}

const shim = (tag: string, text: string) => (tag.startsWith("0000_") ? "SELECT 1;" : text.replace(/vector\(512\)/g, "real[]"));

/** A temp copy of the migrations folder (vector shimmed), with a journal of the given entries. */
function folder(entries: Journal["entries"]): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "clipcart-migtest-"));
  fs.mkdirSync(path.join(out, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta", "_journal.json"), "utf8")) as Journal;
  for (const e of entries) fs.writeFileSync(path.join(out, `${e.tag}.sql`), shim(e.tag, fs.readFileSync(path.join(MIGRATIONS, `${e.tag}.sql`), "utf8")));
  fs.writeFileSync(path.join(out, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
  return out;
}

const describeDb = URL_ ? describe : describe.skip;

describeDb("0009_loras on a throwaway Postgres", () => {
  let sql: postgres.Sql;
  let full: Journal["entries"];
  let upTo0005: Journal["entries"];
  let upTo0007: Journal["entries"];
  const temp: string[] = [];
  const dir = (entries: Journal["entries"]) => {
    const d = folder(entries);
    temp.push(d);
    return d;
  };
  const migrateWith = (entries: Journal["entries"]) => migrate(drizzle(sql), { migrationsFolder: dir(entries) });
  const runFile = async (file: string) => {
    for (const stmt of fs.readFileSync(file, "utf8").split("--> statement-breakpoint")) if (stmt.trim()) await sql.unsafe(stmt);
  };
  const reset = async () => {
    await sql.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  };
  /** Everything 0009 owns, as comparable text. */
  const catalog = async () => ({
    columns: await sql`SELECT column_name, data_type, column_default, is_nullable FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = 'loras' ORDER BY column_name`,
    constraints: await sql`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                           WHERE conrelid IN ('public.loras'::regclass, 'public.generations'::regclass) ORDER BY 1, 2`,
    indexes: await sql`SELECT tablename, indexname, indexdef FROM pg_indexes
                       WHERE schemaname = 'public' AND tablename IN ('loras', 'generations', 'jobs') ORDER BY 1, 2`,
    triggers: await sql`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.loras'::regclass AND NOT tgisinternal ORDER BY 1`,
  });
  const applied = async () => (await sql<{ created_at: string }[]>`SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY id`).map((r) => Number(r.created_at));
  let fresh: Awaited<ReturnType<typeof catalog>>;

  beforeAll(async () => {
    assertThrowaway(URL_!);
    sql = postgres(URL_!, { max: 1, onnotice: () => {} });
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta", "_journal.json"), "utf8")) as Journal;
    full = journal.entries;
    upTo0005 = full.filter((e) => e.idx <= 5);
    upTo0007 = full.filter((e) => e.idx <= 7);
    expect(upTo0007.at(-1)).toEqual(expect.objectContaining({ tag: "0007_videos", when: WHEN_0007_VIDEOS }));
    expect(full.at(-1)).toEqual(expect.objectContaining({ tag: "0009_loras", when: WHEN_0009 }));
  });

  afterAll(async () => {
    await sql?.end();
    for (const d of temp) fs.rmSync(d, { recursive: true, force: true });
  });

  it("fresh DB: the migrator applies 0000-0007 then 0009 and builds the whole loras schema", async () => {
    await reset();
    await migrateWith(full);
    expect((await applied()).at(-1)).toBe(WHEN_0009);
    fresh = await catalog();
    const names = fresh.constraints.map((c) => c.conname);
    for (const n of [
      "loras_pkey",
      "loras_character_id_idempotency_key_key",
      "loras_preset_check",
      "loras_status_check",
      "loras_trigger_word_check",
      "loras_total_steps_check",
      "loras_step_check",
      "loras_ready_has_path_check",
      "loras_photo_ids_check",
      "loras_character_id_characters_id_fk",
      "generations_lora_id_loras_id_fk",
    ])
      expect(names, n).toContain(n);
    const idx = fresh.indexes.map((i) => i.indexname);
    for (const n of ["loras_char_idx", "loras_one_active_idx", "generations_lora_idx", "jobs_train_user_day_idx"]) expect(idx, n).toContain(n);
    expect(fresh.triggers.map((t) => t.tgname)).toEqual(["loras_set_updated_at"]);
    expect(fresh.columns).toHaveLength(20);
  });

  it("running 0009 again (twice) changes nothing and does not fail", async () => {
    await runFile(path.join(MIGRATIONS, "0009_loras.sql"));
    await runFile(path.join(MIGRATIONS, "0009_loras.sql"));
    expect(await catalog()).toEqual(fresh);
    // and the migrator has nothing left to do
    const before = await applied();
    await migrateWith(full);
    expect(await applied()).toEqual(before);
  });

  it("the old 0006 built exactly what 0009 builds (same columns, constraints, indexes, trigger)", async () => {
    await reset();
    await migrateWith(upTo0005);
    await runFile(OLD_0006);
    expect(await catalog()).toEqual(fresh);
  });

  it("dev DB state (0007 applied, old 0006 applied, LoRA rows linked): the migrator applies 0009 and keeps every row and link", async () => {
    await reset();
    // As on the dev DB: 0000-0005, then the old 0006 (recorded), then the real 0007_videos.
    await migrateWith(upTo0005);
    await runFile(OLD_0006);
    await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('old-0006_loras', ${WHEN_OLD_0006})`;
    await migrateWith(upTo0007);
    expect((await applied()).at(-1)).toBe(WHEN_0007_VIDEOS);
    await sql`INSERT INTO "user" (id, name, email) VALUES ('u1', 'Mig Test', 'e2e-lora-migtest@test.clipcart.local')`;
    const [c] = await sql<{ id: string }[]>`INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES ('u1', 'C', '2026-12-v1', now()) RETURNING id`;
    const [l] = await sql<{ id: string }[]>`INSERT INTO loras (character_id, base_model, preset, status, trigger_word, config, photo_ids, volume_path)
      VALUES (${c.id}, 'sdxl', 'quick', 'ready', 'ohwx', '{}'::jsonb, ARRAY[gen_random_uuid()], 'u/u1/c/x/y.safetensors') RETURNING id`;
    const [g] = await sql<{ id: string }[]>`INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, lora_id)
      VALUES ('u1', ${c.id}, 'sdxl', 'lora', 'p', 1, '{}'::jsonb, ${l.id}) RETURNING id`;

    await migrateWith(full);

    expect(await applied()).toContain(WHEN_0009);
    expect((await applied()).at(-1)).toBe(WHEN_0009);
    expect(await catalog()).toEqual(fresh);
    const [row] = await sql<{ lora_id: string }[]>`SELECT lora_id FROM generations WHERE id = ${g.id}`;
    expect(row.lora_id).toBe(l.id);
    expect((await sql`SELECT 1 FROM loras WHERE id = ${l.id}`).length).toBe(1);
  });

  it("a half-made state (constraints, an index, the FK and the trigger missing) is completed", async () => {
    await sql.unsafe(`
      ALTER TABLE generations DROP CONSTRAINT generations_lora_id_loras_id_fk;
      ALTER TABLE loras DROP CONSTRAINT loras_status_check, DROP CONSTRAINT loras_character_id_characters_id_fk,
        DROP CONSTRAINT loras_character_id_idempotency_key_key;
      DROP INDEX loras_one_active_idx; DROP INDEX jobs_train_user_day_idx;
      DROP TRIGGER loras_set_updated_at ON loras;`);
    await runFile(path.join(MIGRATIONS, "0009_loras.sql"));
    expect(await catalog()).toEqual(fresh);
    // the linked generation kept its lora_id through the FK re-add
    expect((await sql`SELECT 1 FROM generations WHERE lora_id IS NOT NULL`).length).toBe(1);
  });

  it("the trap it avoids: an entry dated before the newest applied one is skipped silently", async () => {
    await reset();
    await migrateWith(upTo0007);
    const asOld0006 = full.map((e) => (e.tag === "0009_loras" ? { ...e, when: WHEN_OLD_0006 } : e));
    await migrateWith(asOld0006);
    const [t] = await sql<{ t: string | null }[]>`SELECT to_regclass('public.loras')::text AS t`;
    expect(t.t).toBeNull();
    await reset();
  });
});
