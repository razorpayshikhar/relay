CREATE TYPE "public"."agent_run_status" AS ENUM('running', 'committed', 'pushed', 'pr_opened', 'failed');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"status" "agent_run_status" DEFAULT 'running' NOT NULL,
	"stage" text DEFAULT 'spawned' NOT NULL,
	"autonomy" text NOT NULL,
	"mode" text NOT NULL,
	"repo" text NOT NULL,
	"branch" text NOT NULL,
	"base_branch" text DEFAULT 'main' NOT NULL,
	"cwd" text DEFAULT '' NOT NULL,
	"held" boolean DEFAULT false NOT NULL,
	"commit_sha" text,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"skipped" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"progress" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text,
	"reason" text,
	"cost_usd" numeric,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_work_item_idx" ON "agent_runs" USING btree ("work_item_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_one_live_per_item" ON "agent_runs" USING btree ("work_item_id") WHERE status = 'running';