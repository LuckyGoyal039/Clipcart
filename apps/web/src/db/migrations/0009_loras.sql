-- M4 LoRA (track H). Additive only: a new table, a new FK on generations.lora_id, three indexes, one trigger.
--
-- Why 0009 and why this `when` (1796840000000): the drizzle migrator ignores idx and applies a journal entry only
-- when its `when` is greater than the newest created_at in drizzle.__drizzle_migrations. This file used to be
-- 0006_loras (when 1796729808587), and the shared dev DB already applied it. 0007_videos (when 1796796472859, in
-- dev and applied on the dev DB) came after it, and V4's 0008_talking_videos (when 1796810000000) is in dev too. If the old
-- 0006 reached prod after 0007, drizzle would skip it forever. So it sorts after all of them; its snapshot chains on
-- 0008_talking_videos (in dev since V4). Cloud-first's 0010_* (when 1796850000000) sorts after this one.
-- Rule: whoever merges LAST renumbers their migration after every `when` already in dev, and keeps it idempotent.
--
-- IDEMPOTENT on purpose: on the dev DB the loras table, its constraints, indexes, trigger and the generations FK
-- already exist (from the old 0006), and this file runs again there. On a fresh DB it creates everything.
-- Every statement is guarded (IF NOT EXISTS, or a DO block that checks pg_constraint / pg_trigger first).
-- Proof: src/db/migration-0009-loras.test.ts (opt-in, against a throwaway local Postgres).
-- Keep the guards when regenerating: drizzle-kit writes plain CREATE / ALTER statements.
CREATE TABLE IF NOT EXISTS "loras" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"character_id" uuid NOT NULL,
	"base_model" text NOT NULL,
	"preset" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger_word" text NOT NULL,
	"config" jsonb NOT NULL,
	"photo_ids" uuid[] NOT NULL,
	"step" integer,
	"total_steps" integer,
	"volume_path" text,
	"train_seconds" integer,
	"cost_usd" numeric(10, 4),
	"error_code" text,
	"error_message" text,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Named constraints, each added only when missing (a table made by the old 0006 already has all of them).
DO $$
DECLARE
	c record;
BEGIN
	FOR c IN
		SELECT * FROM (VALUES
			('loras_character_id_idempotency_key_key', 'UNIQUE ("character_id", "idempotency_key")'),
			('loras_preset_check', 'CHECK ("preset" IN (''quick'',''standard''))'),
			('loras_status_check', 'CHECK ("status" IN (''queued'',''training'',''ready'',''failed'',''canceled''))'),
			('loras_trigger_word_check', 'CHECK ("trigger_word" ~ ''^[a-z]{3,12}$'')'),
			('loras_total_steps_check', 'CHECK ("total_steps" IS NULL OR "total_steps" BETWEEN 1 AND 1500)'),
			('loras_step_check', 'CHECK ("step" IS NULL OR ("step" >= 0 AND ("total_steps" IS NULL OR "step" <= "total_steps")))'),
			('loras_ready_has_path_check', 'CHECK ("status" <> ''ready'' OR "volume_path" IS NOT NULL)'),
			('loras_photo_ids_check', 'CHECK (cardinality("photo_ids") BETWEEN 1 AND 20)'),
			('loras_character_id_characters_id_fk', 'FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action')
		) AS t(name, def)
	LOOP
		IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.loras'::regclass AND conname = c.name) THEN
			EXECUTE format('ALTER TABLE "public"."loras" ADD CONSTRAINT %I %s', c.name, c.def);
		END IF;
	END LOOP;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loras_char_idx" ON "loras" USING btree ("character_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loras_one_active_idx" ON "loras" USING btree ("character_id") WHERE status IN ('queued','training');--> statement-breakpoint
-- The generations FK. Only when it is missing: first clear any lora_id that points at no lora (none exist before
-- this feature), so the FK is always valid. A lora_id that points at a real lora is never touched, so running this
-- file again on the dev DB keeps every LoRA generation's link.
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = 'public.generations'::regclass AND conname = 'generations_lora_id_loras_id_fk'
	) THEN
		UPDATE "generations" g SET "lora_id" = NULL
		WHERE g."lora_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "loras" l WHERE l."id" = g."lora_id");
		ALTER TABLE "generations" ADD CONSTRAINT "generations_lora_id_loras_id_fk" FOREIGN KEY ("lora_id") REFERENCES "public"."loras"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "generations_lora_idx" ON "generations" USING btree ("lora_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_train_user_day_idx" ON "jobs" USING btree (("payload"->>'userId'),"created_at") WHERE type = 'train_lora';--> statement-breakpoint
-- updated_at for the Python worker's raw SQL too (same as 0002), added only when missing.
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.loras'::regclass AND tgname = 'loras_set_updated_at' AND NOT tgisinternal
	) THEN
		CREATE TRIGGER loras_set_updated_at BEFORE UPDATE ON loras FOR EACH ROW EXECUTE FUNCTION set_updated_at();
	END IF;
END $$;
