CREATE TABLE "worker_heartbeats" (
	"worker_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"host" text NOT NULL,
	"job_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"state" text NOT NULL,
	"current_job_id" uuid,
	"info" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "worker_heartbeats_kind_check" CHECK ("worker_heartbeats"."kind" IN ('local','modal','bench')),
	CONSTRAINT "worker_heartbeats_state_check" CHECK ("worker_heartbeats"."state" IN ('starting','idle','busy','paused','stopped'))
);
--> statement-breakpoint
CREATE INDEX "worker_heartbeats_seen_idx" ON "worker_heartbeats" USING btree ("last_seen_at" DESC NULLS LAST);