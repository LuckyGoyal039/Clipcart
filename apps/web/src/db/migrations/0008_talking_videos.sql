-- V4: talking videos. A `kind` on videos (animate | talking), the talking columns (voice, audio_duration_ms,
-- tts_engine) and the generate_talking job type (docs/02-system-design.md section 15).
--
-- Why this `when` (1796810000000, set by hand): the drizzle migrator ignores idx and applies an entry only when its
-- `when` is greater than the newest created_at in drizzle.__drizzle_migrations. It must sort after 0007_videos
-- (1796796472859) and after V3's reserved slot (1796800000000), and it must stay fixed across renumbering.
-- V3 adds no migration, so this is 0008 (prevId = 0007's snapshot id). If a later branch inserts a migration
-- before this one, it needs a `when` above 1796810000000, or any DB that ran this file skips it silently.
-- Rollout: apply this BEFORE any V4 web build or V4 worker uses the DB. V4 reads `kind`/`voice` on every video
-- (drizzle select, LOAD_VIDEO_SQL), and the V4 worker refuses to start without these columns (schema_too_old).
-- Existing rows become kind 'animate' (a constant default: the ALTER is instant) and satisfy every new CHECK.
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT "videos_duration_s_check";--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "kind" text DEFAULT 'animate' NOT NULL;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "voice" text;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "audio_duration_ms" integer;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN "tts_engine" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("jobs"."type" IN ('analyze_photos','train_lora','generate','generate_video','generate_talking'));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_kind_check" CHECK ("videos"."kind" IN ('animate','talking'));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_voice_check" CHECK ("videos"."voice" IS NULL OR "videos"."voice" ~ '^[a-z][a-z0-9_]{0,39}$');--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_audio_duration_ms_check" CHECK ("videos"."audio_duration_ms" IS NULL OR "videos"."audio_duration_ms" BETWEEN 1 AND 60000);--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_kind_fields_check" CHECK (("videos"."kind" = 'animate' AND "videos"."voice" IS NULL AND "videos"."audio_duration_ms" IS NULL AND "videos"."tts_engine" IS NULL) OR ("videos"."kind" = 'talking' AND "videos"."voice" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_duration_s_check" CHECK (("videos"."kind" = 'animate' AND "videos"."duration_s" BETWEEN 1 AND 10) OR ("videos"."kind" = 'talking' AND "videos"."duration_s" BETWEEN 1 AND 60));
