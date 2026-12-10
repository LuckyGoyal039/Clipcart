-- Test fixture, NOT a migration (drizzle reads only migrations/meta/_journal.json).
-- The exact SQL of the old 0006_loras (commit b2299c2) that the shared dev DB applied on 2026-12-08.
-- migration-0009-loras.test.ts replays it to rebuild the dev DB state and proves 0009_loras applies on top.
-- M4 LoRA (track H). Additive only: a new table, a new FK on the always-NULL generations.lora_id, three indexes.
-- Numbered 0006 and dated after track C's 0004_eval_tables and track I's 0005_worker_heartbeats (both already
-- applied to the shared dev DB), so drizzle applies it there and skips nothing. Its snapshot still chains on
-- 0003_photo_analysis: the journal/snapshot conflicts with C and I are resolved when those branches merge.
CREATE TABLE "loras" (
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
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loras_character_id_idempotency_key_key" UNIQUE("character_id","idempotency_key"),
	CONSTRAINT "loras_preset_check" CHECK ("loras"."preset" IN ('quick','standard')),
	CONSTRAINT "loras_status_check" CHECK ("loras"."status" IN ('queued','training','ready','failed','canceled')),
	CONSTRAINT "loras_trigger_word_check" CHECK ("loras"."trigger_word" ~ '^[a-z]{3,12}$'),
	CONSTRAINT "loras_total_steps_check" CHECK ("loras"."total_steps" IS NULL OR "loras"."total_steps" BETWEEN 1 AND 1500),
	CONSTRAINT "loras_step_check" CHECK ("loras"."step" IS NULL OR ("loras"."step" >= 0 AND ("loras"."total_steps" IS NULL OR "loras"."step" <= "loras"."total_steps"))),
	CONSTRAINT "loras_ready_has_path_check" CHECK ("loras"."status" <> 'ready' OR "loras"."volume_path" IS NOT NULL),
	CONSTRAINT "loras_photo_ids_check" CHECK (cardinality("loras"."photo_ids") BETWEEN 1 AND 20)
);
--> statement-breakpoint
ALTER TABLE "loras" ADD CONSTRAINT "loras_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loras_char_idx" ON "loras" USING btree ("character_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "loras_one_active_idx" ON "loras" USING btree ("character_id") WHERE status IN ('queued','training');--> statement-breakpoint
-- Hand-written (keep when regenerating): no generation has a lora_id yet; this makes the new FK always valid.
UPDATE "generations" SET "lora_id" = NULL WHERE "lora_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_lora_id_loras_id_fk" FOREIGN KEY ("lora_id") REFERENCES "public"."loras"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "generations_lora_idx" ON "generations" USING btree ("lora_id");--> statement-breakpoint
CREATE INDEX "jobs_train_user_day_idx" ON "jobs" USING btree (("payload"->>'userId'),"created_at") WHERE type = 'train_lora';--> statement-breakpoint
-- Hand-written (keep when regenerating): updated_at for the Python worker's raw SQL too (same as 0002).
CREATE TRIGGER loras_set_updated_at BEFORE UPDATE ON loras FOR EACH ROW EXECUTE FUNCTION set_updated_at();
