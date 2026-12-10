-- Cloud-first stage B: video and talking-video jobs write their own usage_events rows (the Modal media pool,
-- plus the remote GPU seconds of a real-model call). Widening only: every existing row stays valid.
-- Idempotent (DROP ... IF EXISTS), so applying it by hand on the dev DB before 0008/0009 is harmless.
ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_kind_check";--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_kind_check" CHECK ("usage_events"."kind" IN ('generate','train_lora','analyze_photos','bench','generate_video','generate_talking'));
