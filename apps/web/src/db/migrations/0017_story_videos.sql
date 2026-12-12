-- Story mode: a `story` video joins 2-6 scenes (one of the user's images + a motion line + a camera each) into one
-- mp4 with short crossfades, with an optional voiceover over the whole story. Expand only: every existing row stays
-- valid and the old code (which writes animate and talking rows only) still passes every CHECK.
--   videos.scenes                 new nullable jsonb: the scene list [{generationId, imageId, motion, camera}] (ids only)
--   videos_kind_check             + 'story'
--   videos_prompt_check           story rows may have an empty prompt (no voiceover); others unchanged
--   videos_duration_s_check       story 2-40 s; animate and talking unchanged
--   videos_kind_fields_check      a story has scenes, and a voice whenever it has a script
--   videos_scenes_check           scenes only on story rows, and always a json array
--   jobs_type_check               + 'generate_story' (claimed by the Modal media pool)
-- Why this `when` (1796920000000, set by hand): reserved for story mode, above every migration before it, so a DB
-- that applied an earlier one never skips this file. Each DROP is paired with an ADD of the same name in this one
-- transaction (the migration guard allows that); IF EXISTS / IF NOT EXISTS keep a hand-applied run harmless.
ALTER TABLE "jobs" DROP CONSTRAINT IF EXISTS "jobs_type_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_prompt_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_duration_s_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_kind_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_kind_fields_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_scenes_check";--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "scenes" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("jobs"."type" IN ('analyze_photos','train_lora','generate','generate_video','generate_talking','face_compare','generate_story'));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_prompt_check" CHECK (("videos"."kind" = 'animate' AND char_length("videos"."prompt") BETWEEN 1 AND 500) OR ("videos"."kind" = 'talking' AND char_length("videos"."prompt") BETWEEN 1 AND 2500) OR ("videos"."kind" = 'story' AND char_length("videos"."prompt") BETWEEN 0 AND 500));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_duration_s_check" CHECK (("videos"."kind" = 'animate' AND "videos"."duration_s" BETWEEN 1 AND 10) OR ("videos"."kind" = 'talking' AND "videos"."duration_s" BETWEEN 1 AND 180) OR ("videos"."kind" = 'story' AND "videos"."duration_s" BETWEEN 2 AND 40));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_kind_check" CHECK ("videos"."kind" IN ('animate','talking','story'));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_kind_fields_check" CHECK (("videos"."kind" = 'animate' AND "videos"."voice" IS NULL AND "videos"."audio_duration_ms" IS NULL AND "videos"."tts_engine" IS NULL) OR ("videos"."kind" = 'talking' AND "videos"."voice" IS NOT NULL) OR ("videos"."kind" = 'story' AND "videos"."scenes" IS NOT NULL AND ("videos"."voice" IS NOT NULL OR char_length("videos"."prompt") = 0)));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_scenes_check" CHECK ("videos"."scenes" IS NULL OR ("videos"."kind" = 'story' AND jsonb_typeof("videos"."scenes") = 'array'));
