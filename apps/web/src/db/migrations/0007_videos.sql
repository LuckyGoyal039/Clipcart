-- V2: image -> video. The videos table and the generate_video job type (docs/02-system-design.md section 14).
--
-- Why 0007 and not 0006: the parked lora-training branch owns 0006_loras (journal when = 1796729808587),
-- and the dev DB has already applied it. The drizzle migrator ignores idx and applies an entry only when
-- its `when` is greater than the newest created_at in drizzle.__drizzle_migrations, so this entry's `when`
-- must be > 1796729808587 (apps/web/src/db/migrations-journal.test.ts checks it). drizzle-kit numbers the
-- next file as the last journal idx + 1, so the next `db:generate` comes out as 0008_* on its own.
-- WARNING for whoever merges lora-training: 0006_loras has a LOWER `when` than this file, so any DB that
-- applied 0007 without 0006 silently skips loras. Renumber it to 0008 with a new `when` and idempotent SQL,
-- or mark it applied by hand (see the design doc's migration note).
CREATE TABLE "videos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"character_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_generation_id" uuid,
	"source_image_id" uuid,
	"source_photo_id" uuid,
	"source_storage_key" text NOT NULL,
	"prompt" text NOT NULL,
	"duration_s" smallint NOT NULL,
	"motion" text NOT NULL,
	"aspect" text NOT NULL,
	"seed" bigint NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"stage" text DEFAULT 'queued' NOT NULL,
	"progress" smallint DEFAULT 0 NOT NULL,
	"idempotency_key" text,
	"engine" text,
	"storage_key" text,
	"poster_key" text,
	"thumb_key" text,
	"width" integer,
	"height" integer,
	"fps" smallint,
	"frame_count" integer,
	"duration_ms" integer,
	"size_bytes" integer,
	"gpu_type" text,
	"queue_ms" integer,
	"run_ms" integer,
	"error_code" text,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "videos_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "videos_user_id_idempotency_key_key" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "videos_source_kind_check" CHECK ("videos"."source_kind" IN ('generation_image','character_photo')),
	CONSTRAINT "videos_source_check" CHECK (("videos"."source_kind" = 'generation_image' AND "videos"."source_photo_id" IS NULL) OR ("videos"."source_kind" = 'character_photo' AND "videos"."source_image_id" IS NULL AND "videos"."source_generation_id" IS NULL)),
	CONSTRAINT "videos_prompt_check" CHECK (char_length("videos"."prompt") BETWEEN 1 AND 500),
	CONSTRAINT "videos_duration_s_check" CHECK ("videos"."duration_s" BETWEEN 1 AND 10),
	CONSTRAINT "videos_motion_check" CHECK ("videos"."motion" IN ('auto','zoom_in','zoom_out','pan_left','pan_right')),
	CONSTRAINT "videos_aspect_check" CHECK ("videos"."aspect" IN ('source','landscape','portrait','square')),
	CONSTRAINT "videos_status_check" CHECK ("videos"."status" IN ('queued','running','succeeded','failed','canceled')),
	CONSTRAINT "videos_progress_check" CHECK ("videos"."progress" BETWEEN 0 AND 100),
	CONSTRAINT "videos_size_bytes_check" CHECK ("videos"."size_bytes" IS NULL OR "videos"."size_bytes" BETWEEN 1 AND 52428800),
	CONSTRAINT "videos_succeeded_has_files_check" CHECK ("videos"."status" <> 'succeeded' OR ("videos"."storage_key" IS NOT NULL AND "videos"."poster_key" IS NOT NULL AND "videos"."thumb_key" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_source_generation_id_generations_id_fk" FOREIGN KEY ("source_generation_id") REFERENCES "public"."generations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_source_image_id_generation_images_id_fk" FOREIGN KEY ("source_image_id") REFERENCES "public"."generation_images"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_source_photo_id_character_photos_id_fk" FOREIGN KEY ("source_photo_id") REFERENCES "public"."character_photos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "videos_user_idx" ON "videos" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "videos_char_idx" ON "videos" USING btree ("character_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "videos_source_generation_idx" ON "videos" USING btree ("source_generation_id");--> statement-breakpoint
CREATE INDEX "videos_source_image_idx" ON "videos" USING btree ("source_image_id");--> statement-breakpoint
CREATE INDEX "videos_source_photo_idx" ON "videos" USING btree ("source_photo_id");--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("jobs"."type" IN ('analyze_photos','train_lora','generate','generate_video'));
--> statement-breakpoint
-- Hand-written (keep when regenerating): keep updated_at current for every writer, including the
-- Python worker's raw SQL (same as 0002_updated_at_triggers).
CREATE TRIGGER videos_set_updated_at BEFORE UPDATE ON videos FOR EACH ROW EXECUTE FUNCTION set_updated_at();
