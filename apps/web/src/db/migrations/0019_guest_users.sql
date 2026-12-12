-- "Try it free": guests (Better Auth's anonymous plugin) make one image without signing up.
-- user.is_anonymous marks a guest (the plugin's field); the Modal sweep deletes guests not linked within 24 h.
-- generations.guest_ip_hash is set only on a guest's generation (a keyed hash of the client IP, never the IP): the
-- per-IP and site-wide daily guest caps count it, and it stays when the guest signs up and the row moves.
-- Expand only: a nullable column with a default, a nullable column and two partial indexes. Idempotent.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "is_anonymous" boolean DEFAULT false;--> statement-breakpoint
ALTER TABLE "generations" ADD COLUMN IF NOT EXISTS "guest_ip_hash" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_anonymous_created_idx" ON "user" USING btree ("created_at") WHERE "user"."is_anonymous" = true;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "generations_guest_day_idx" ON "generations" USING btree ("created_at") WHERE "generations"."guest_ip_hash" IS NOT NULL;
