-- Talking videos up to 3 minutes (was 60 s). Widening only: every existing row stays valid, and the old code (which
-- writes at most 500 code points, 60 s and 60000 ms) still passes every CHECK.
--   videos_prompt_check             animate 1-500 code points (unchanged), talking 1-2500 (the script)
--   videos_duration_s_check         animate 1-10 s (unchanged), talking 1-180 s
--   videos_audio_duration_ms_check  1-180000 ms
-- Why this `when` (1796870000000, set by hand): it must sort after 0011 (1796860000000, reserved by the
-- optional-character branch) so a DB that applied 0011 never skips this file. Merge 0011 first.
-- Each DROP is paired with an ADD of the same name in this one transaction (the migration guard allows that).
ALTER TABLE "videos" DROP CONSTRAINT "videos_prompt_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT "videos_duration_s_check";--> statement-breakpoint
ALTER TABLE "videos" DROP CONSTRAINT "videos_audio_duration_ms_check";--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_prompt_check" CHECK (("videos"."kind" = 'animate' AND char_length("videos"."prompt") BETWEEN 1 AND 500) OR ("videos"."kind" = 'talking' AND char_length("videos"."prompt") BETWEEN 1 AND 2500));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_duration_s_check" CHECK (("videos"."kind" = 'animate' AND "videos"."duration_s" BETWEEN 1 AND 10) OR ("videos"."kind" = 'talking' AND "videos"."duration_s" BETWEEN 1 AND 180));--> statement-breakpoint
ALTER TABLE "videos" ADD CONSTRAINT "videos_audio_duration_ms_check" CHECK ("videos"."audio_duration_ms" IS NULL OR "videos"."audio_duration_ms" BETWEEN 1 AND 180000);
