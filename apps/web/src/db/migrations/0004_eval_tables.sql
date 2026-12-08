CREATE TABLE "eval_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"subject_code" text NOT NULL,
	"subject_kind" text NOT NULL,
	"prompt_id" text NOT NULL,
	"prompt_category" text NOT NULL,
	"base_model" text NOT NULL,
	"face_method" text NOT NULL,
	"seed" bigint NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"storage_key" text,
	"thumb_key" text,
	"face_detected" boolean DEFAULT false NOT NULL,
	"identity_pass" boolean DEFAULT false NOT NULL,
	"arcface_score" real,
	"arcface_ref_score" real,
	"sface_score" real,
	"clip_score" real,
	"face_pose" jsonb,
	"kps_dist" real,
	"pose_copy" boolean,
	"run_ms" integer NOT NULL,
	"cost_usd" numeric(10, 6) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eval_results_run_cell_key" UNIQUE("run_id","subject_code","prompt_id","base_model","face_method","seed"),
	CONSTRAINT "eval_results_subject_code_check" CHECK ("eval_results"."subject_code" ~ '^S[0-9]{2,3}$'),
	CONSTRAINT "eval_results_subject_kind_check" CHECK ("eval_results"."subject_kind" IN ('synthetic','consented')),
	CONSTRAINT "eval_results_status_check" CHECK ("eval_results"."status" IN ('succeeded','failed'))
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"git_commit" text NOT NULL,
	"git_dirty" boolean DEFAULT false NOT NULL,
	"prompt_set_version" text NOT NULL,
	"subject_set" text NOT NULL,
	"calibration" jsonb NOT NULL,
	"config" jsonb NOT NULL,
	"config_sha256" text NOT NULL,
	"gpu_type" text NOT NULL,
	"cost_basis" text NOT NULL,
	"image_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"total_cost_usd" numeric(10, 4) DEFAULT '0' NOT NULL,
	"summary" jsonb,
	"published" boolean DEFAULT false NOT NULL,
	"published_at" timestamp with time zone,
	"notes" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eval_runs_name_unique" UNIQUE("name"),
	CONSTRAINT "eval_runs_mode_check" CHECK ("eval_runs"."mode" IN ('smoke','quick','full')),
	CONSTRAINT "eval_runs_status_check" CHECK ("eval_runs"."status" IN ('running','paused','done','failed')),
	CONSTRAINT "eval_runs_publish_check" CHECK (NOT "eval_runs"."published" OR ("eval_runs"."mode" <> 'smoke' AND "eval_runs"."status" = 'done' AND "eval_runs"."summary" IS NOT NULL AND NOT "eval_runs"."git_dirty"))
);
--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "eval_results_run_idx" ON "eval_results" USING btree ("run_id","face_method");--> statement-breakpoint
CREATE INDEX "eval_runs_published_idx" ON "eval_runs" USING btree ("finished_at" DESC NULLS LAST) WHERE published;--> statement-breakpoint
-- Hand-written (keep when regenerating): keep updated_at current for every writer, including the
-- Python bench's raw SQL (the 0002 pattern; set_updated_at() exists since 0002).
CREATE TRIGGER eval_runs_set_updated_at BEFORE UPDATE ON eval_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
