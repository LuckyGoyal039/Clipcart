ALTER TABLE "character_photos" ADD COLUMN "quality" real;--> statement-breakpoint
ALTER TABLE "character_photos" ADD COLUMN "analysis" jsonb;--> statement-breakpoint
ALTER TABLE "character_photos" ADD COLUMN "analyzed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "character_photos" ADD CONSTRAINT "character_photos_reject_reason_check" CHECK ("character_photos"."reject_reason" IS NULL OR "character_photos"."reject_reason" IN ('no_face','multiple_faces','face_too_small','too_blurry','duplicate','different_person','unreadable'));--> statement-breakpoint
-- Hand-written (keep when regenerating): queue one analyze_photos job per character that still has
-- `uploaded` photos, so characters created before M2 are checked instead of blocking generation.
INSERT INTO "jobs" ("type", "payload", "request_id")
SELECT 'analyze_photos', jsonb_build_object('characterId', c.id::text, 'reason', 'backfill'), 'migration-0003'
  FROM "characters" c
 WHERE EXISTS (SELECT 1 FROM "character_photos" p WHERE p.character_id = c.id AND p.status = 'uploaded');
