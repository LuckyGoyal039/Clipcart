-- Story scripts: a `script` video is made from a pasted story (characters, dialogue, action lines) and runs up to
-- 12 minutes. It has no single character (its cast lives in settings.script), so character_id and source_storage_key
-- become nullable for it only; its source is its first keyframe generation (source_kind 'generation_image',
-- source_generation_id set, image and key null until the worker reads them). Expand only: every existing row stays
-- valid, and the animate / talking / story branches of every CHECK keep 0020's text.
--   videos.character_id, videos.source_storage_key   DROP NOT NULL
--   videos_character_required_check   new: both still required for every kind but script
--   videos_kind_check                 + 'script'
--   videos_prompt_check               script: the story, 1-30000 code points
--   videos_duration_s_check           script: 2-720 s
--   videos_audio_duration_ms_check    script: 1-720000 ms (others still 1-180000)
--   videos_size_bytes_check           script: 1-209715200 bytes (others still 1-52428800)
--   videos_kind_fields_check          script: scenes required (voice = the narrator's voice or null)
--   videos_scenes_check, videos_coherency_check   allowed on story and script rows
-- Why this `when` (1796960000000, set by hand): above 0020 (1796950000000), so a DB that applied an earlier one never
-- skips this file. Each DROP CONSTRAINT is paired with an ADD of the same name in this one transaction (the migration
-- guard allows that); IF EXISTS keeps a hand-applied run harmless.
ALTER TABLE "videos" ALTER COLUMN "character_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "videos" ALTER COLUMN "source_storage_key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_character_required_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_kind_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_prompt_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_duration_s_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_audio_duration_ms_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_size_bytes_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_kind_fields_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_scenes_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_coherency_check";--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_character_required_check" CHECK ("videos"."kind" = 'script' OR ("videos"."character_id" IS NOT NULL AND "videos"."source_storage_key" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_kind_check" CHECK ("videos"."kind" IN ('animate','talking','story','script'));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_prompt_check" CHECK (("videos"."kind" = 'animate' AND char_length("videos"."prompt") BETWEEN 1 AND 500) OR ("videos"."kind" = 'talking' AND char_length("videos"."prompt") BETWEEN 1 AND 2500) OR ("videos"."kind" = 'story' AND char_length("videos"."prompt") BETWEEN 0 AND 2500) OR ("videos"."kind" = 'script' AND char_length("videos"."prompt") BETWEEN 1 AND 30000));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_duration_s_check" CHECK (("videos"."kind" = 'animate' AND "videos"."duration_s" BETWEEN 1 AND 10) OR ("videos"."kind" = 'talking' AND "videos"."duration_s" BETWEEN 1 AND 180) OR ("videos"."kind" = 'story' AND "videos"."duration_s" BETWEEN 2 AND 180) OR ("videos"."kind" = 'script' AND "videos"."duration_s" BETWEEN 2 AND 720));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_audio_duration_ms_check" CHECK ("videos"."audio_duration_ms" IS NULL OR ("videos"."kind" <> 'script' AND "videos"."audio_duration_ms" BETWEEN 1 AND 180000) OR ("videos"."kind" = 'script' AND "videos"."audio_duration_ms" BETWEEN 1 AND 720000));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_size_bytes_check" CHECK ("videos"."size_bytes" IS NULL OR ("videos"."kind" <> 'script' AND "videos"."size_bytes" BETWEEN 1 AND 52428800) OR ("videos"."kind" = 'script' AND "videos"."size_bytes" BETWEEN 1 AND 209715200));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_kind_fields_check" CHECK (("videos"."kind" = 'animate' AND "videos"."voice" IS NULL AND "videos"."audio_duration_ms" IS NULL AND "videos"."tts_engine" IS NULL) OR ("videos"."kind" = 'talking' AND "videos"."voice" IS NOT NULL) OR ("videos"."kind" = 'story' AND "videos"."scenes" IS NOT NULL AND ("videos"."voice" IS NOT NULL OR char_length("videos"."prompt") = 0)) OR ("videos"."kind" = 'script' AND "videos"."scenes" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_scenes_check" CHECK ("videos"."scenes" IS NULL OR ("videos"."kind" IN ('story','script') AND jsonb_typeof("videos"."scenes") = 'array'));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_coherency_check" CHECK ("videos"."coherency" IS NULL OR ("videos"."kind" IN ('story','script') AND jsonb_typeof("videos"."coherency") = 'object'));
