-- Photoshoot packs: one click makes 5 generations (one per scene) that share a pack id and the pack's name, so the
-- app can show them together ("Pack: Travel") and allow one running pack per user. Expand only: two nullable
-- columns, every existing row stays valid (a normal generation has no pack). Idempotent (IF NOT EXISTS).
ALTER TABLE "generations" ADD COLUMN IF NOT EXISTS "pack_id" uuid;--> statement-breakpoint
ALTER TABLE "generations" ADD COLUMN IF NOT EXISTS "pack_name" text;
