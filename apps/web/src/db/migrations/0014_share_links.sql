-- Public share links: one creation (a generation or a video) can be opened by anyone holding its random token.
-- Expand only: two nullable columns per table and a partial unique index (only shared rows hold a token).
-- Idempotent (IF NOT EXISTS), so applying it by hand first is harmless.
ALTER TABLE "generations" ADD COLUMN IF NOT EXISTS "share_token" text;--> statement-breakpoint
ALTER TABLE "generations" ADD COLUMN IF NOT EXISTS "shared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "share_token" text;--> statement-breakpoint
ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "shared_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "generations_share_token_idx" ON "generations" USING btree ("share_token") WHERE share_token IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "videos_share_token_idx" ON "videos" USING btree ("share_token") WHERE share_token IS NOT NULL;
