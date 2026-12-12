-- A photo under 256 px on its short side gets its own reject reason, too_small ("Photo too small" in the app),
-- instead of unreadable. Widening only: every existing row stays valid. Idempotent (DROP ... IF EXISTS).
ALTER TABLE "character_photos" DROP CONSTRAINT IF EXISTS "character_photos_reject_reason_check";--> statement-breakpoint
ALTER TABLE "character_photos" ADD CONSTRAINT "character_photos_reject_reason_check" CHECK ("character_photos"."reject_reason" IS NULL OR "character_photos"."reject_reason" IN ('no_face','multiple_faces','face_too_small','too_blurry','duplicate','different_person','unreadable','too_small'));
