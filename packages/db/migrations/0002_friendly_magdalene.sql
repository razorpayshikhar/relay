ALTER TYPE "public"."work_item_type" ADD VALUE 'epic';--> statement-breakpoint
ALTER TYPE "public"."work_item_type" ADD VALUE 'story';--> statement-breakpoint
ALTER TYPE "public"."work_item_type" ADD VALUE 'task';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "plan_run_tasks" (
	"plan_run_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"blockers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"agent_run_id" uuid,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "plan_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"root_item_id" uuid NOT NULL,
	"spec_plan_id" uuid,
	"status" text DEFAULT 'running' NOT NULL,
	"concurrency" integer DEFAULT 3 NOT NULL,
	"gate" text DEFAULT 'pr' NOT NULL,
	"requested_by" text DEFAULT '' NOT NULL,
	"reason" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "source_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"ref" text DEFAULT '' NOT NULL,
	"text" text NOT NULL,
	"hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "spec_plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source_document_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"plan" jsonb NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"epic_item_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "plan_run_tasks_pk" ON "plan_run_tasks" USING btree ("plan_run_id","work_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "plan_run_tasks_item_idx" ON "plan_run_tasks" USING btree ("work_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "plan_runs_root_idx" ON "plan_runs" USING btree ("root_item_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "plan_runs_one_live_per_root" ON "plan_runs" USING btree ("root_item_id") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "source_documents_hash_idx" ON "source_documents" USING btree ("hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "spec_plans_document_idx" ON "spec_plans" USING btree ("source_document_id","created_at");