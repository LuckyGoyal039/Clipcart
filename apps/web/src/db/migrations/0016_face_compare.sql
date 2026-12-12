-- The Face match game: the face_compares table and the face_compare job type. Expand only: a new table and a wider
-- jobs_type_check (every existing row stays valid; old code never writes the new type).
-- `when` 1796910000000 (set by hand, the slot reserved for this feature) sorts after 0010_usage_media_kinds and after
-- the other open branches' 0011-0014; its snapshot chains on the newest snapshot in dev when it merges.
-- Idempotent (IF NOT EXISTS, DROP ... IF EXISTS), so applying it twice is harmless.
CREATE TABLE IF NOT EXISTS "face_compares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"score" real,
	"face_a" boolean,
	"face_b" boolean,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "face_compares_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "face_compares_status_check" CHECK ("face_compares"."status" IN ('waiting','running','done','failed')),
	CONSTRAINT "face_compares_score_check" CHECK ("face_compares"."score" IS NULL OR "face_compares"."score" BETWEEN -1 AND 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "face_compares_user_idx" ON "face_compares" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT IF EXISTS "jobs_type_check";--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("jobs"."type" IN ('analyze_photos','train_lora','generate','generate_video','generate_talking','face_compare'));
