-- Long story: a `story` video joins up to 36 scenes (about 3 minutes) with per-seam joins (cut, dissolve, continue),
-- and the worker stores a coherency report per story. Expand only: every existing row stays valid, the old web
-- (<= 6 scenes, <= 500-character voiceover) still passes every CHECK, and the old worker never writes `coherency`.
--   videos.coherency              new nullable jsonb, written by the worker only: per-scene checks + a 0-100 score
--   videos_prompt_check           story voiceover 0-2500 code points (was 0-500); animate and talking unchanged
--   videos_duration_s_check       story 2-180 s (was 2-40); animate and talking unchanged
--   videos_coherency_check        coherency only on story rows, and always a json object
-- Why this `when` (1796950000000, set by hand): reserved for the long story, above every migration before it (0019
-- is 1796940000000), so a DB that applied an earlier one never skips this file. Each DROP is paired with an ADD of
-- the same name in this one transaction (the migration guard allows that); IF EXISTS / IF NOT EXISTS keep a
-- hand-applied run harmless.
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_prompt_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_duration_s_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT IF EXISTS "videos_coherency_check";--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "coherency" jsonb;--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_prompt_check" CHECK (("videos"."kind" = 'animate' AND char_length("videos"."prompt") BETWEEN 1 AND 500) OR ("videos"."kind" = 'talking' AND char_length("videos"."prompt") BETWEEN 1 AND 2500) OR ("videos"."kind" = 'story' AND char_length("videos"."prompt") BETWEEN 0 AND 2500));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_duration_s_check" CHECK (("videos"."kind" = 'animate' AND "videos"."duration_s" BETWEEN 1 AND 10) OR ("videos"."kind" = 'talking' AND "videos"."duration_s" BETWEEN 1 AND 180) OR ("videos"."kind" = 'story' AND "videos"."duration_s" BETWEEN 2 AND 180));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_coherency_check" CHECK ("videos"."coherency" IS NULL OR ("videos"."kind" = 'story' AND jsonb_typeof("videos"."coherency") = 'object'));
