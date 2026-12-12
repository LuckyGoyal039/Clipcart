-- Plain text-to-image: a generation may have no character (it then runs prompt_only, with no reference photo
-- and no face score). Widening only: every existing row stays valid. Idempotent (DROP NOT NULL on a nullable
-- column is a no-op), so applying it by hand first is harmless.
ALTER TABLE "generations" ALTER COLUMN "character_id" DROP NOT NULL;
