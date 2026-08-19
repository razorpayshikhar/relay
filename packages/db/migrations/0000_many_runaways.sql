CREATE TYPE "public"."actor_type" AS ENUM('human', 'agent', 'system');--> statement-breakpoint
CREATE TYPE "public"."agent_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."attention_kind" AS ENUM('review_unit', 'draft_confirm', 'agent_blocker', 'handoff', 'dependency_request', 'incident_triage');--> statement-breakpoint
CREATE TYPE "public"."attention_status" AS ENUM('pending', 'resolved', 'dismissed');--> statement-breakpoint
CREATE TYPE "public"."capability_signal" AS ENUM('merged', 'reverted', 'accepted', 'override', 'handoff');--> statement-breakpoint
CREATE TYPE "public"."draft_status" AS ENUM('pending', 'confirmed', 'discarded', 'linked');--> statement-breakpoint
CREATE TYPE "public"."link_kind" AS ENUM('pr', 'slack_thread', 'blocks', 'blocked_by', 'related', 'duplicate_of');--> statement-breakpoint
CREATE TYPE "public"."pr_state" AS ENUM('open', 'merged', 'closed');--> statement-breakpoint
CREATE TYPE "public"."project_status" AS ENUM('backlog', 'planned', 'in_progress', 'paused', 'completed', 'canceled');--> statement-breakpoint
CREATE TYPE "public"."review_unit_status" AS ENUM('pending', 'approved', 'changes_requested', 'cleared');--> statement-breakpoint
CREATE TYPE "public"."risk" AS ENUM('low', 'medium', 'high');--> statement-breakpoint
CREATE TYPE "public"."session_state" AS ENUM('active', 'blocked', 'handed_off', 'completed');--> statement-breakpoint
CREATE TYPE "public"."sim_kind" AS ENUM('slack_channel', 'github_pr');--> statement-breakpoint
CREATE TYPE "public"."source" AS ENUM('github', 'slack', 'mcp', 'ui', 'cron', 'alert', 'system');--> statement-breakpoint
CREATE TYPE "public"."verdict" AS ENUM('auto_cleared', 'agent_review', 'needs_human');--> statement-breakpoint
CREATE TYPE "public"."via" AS ENUM('live', 'replay');--> statement-breakpoint
CREATE TYPE "public"."work_item_type" AS ENUM('issue', 'incident', 'dependency');--> statement-breakpoint
CREATE TYPE "public"."workflow_category" AS ENUM('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "activities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_id" text,
	"body" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"state" "session_state" DEFAULT 'active' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"display_name" text NOT NULL,
	"api_key_hash" text NOT NULL,
	"avatar_color" text NOT NULL,
	"scopes" jsonb DEFAULT '{"teams":[],"repos":[],"tools":[]}'::jsonb NOT NULL,
	"trust_score" numeric DEFAULT '50' NOT NULL,
	"stats" jsonb DEFAULT '{"prs_merged":0,"prs_reverted":0,"reviews_accepted":0,"handoffs":0,"overrides":0}'::jsonb NOT NULL,
	"status" "agent_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "attention_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "attention_kind" NOT NULL,
	"ref" jsonb NOT NULL,
	"title" text NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"score" numeric DEFAULT '0' NOT NULL,
	"score_components" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "attention_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "capability_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"category" text NOT NULL,
	"signal" "capability_signal" NOT NULL,
	"work_item_id" uuid,
	"review_unit_id" uuid,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "comments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"author_type" "actor_type" NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deploys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"service" text NOT NULL,
	"sha" text NOT NULL,
	"title" text NOT NULL,
	"deployed_at" timestamp with time zone NOT NULL,
	"pr_ref" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slack_channel" text NOT NULL,
	"slack_thread_ts" text NOT NULL,
	"proposed" jsonb NOT NULL,
	"similar_item_id" uuid,
	"similarity" numeric,
	"clarifications" jsonb,
	"status" "draft_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"source" "source" NOT NULL,
	"type" text NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_id" text,
	"payload" jsonb NOT NULL,
	"touched" jsonb DEFAULT '[]'::jsonb,
	"dedupe_key" text,
	"via" "via" DEFAULT 'live' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "labels" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"team_id" uuid
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"kind" "link_kind" NOT NULL,
	"target" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"lead_user_id" uuid,
	"status" "project_status" DEFAULT 'backlog' NOT NULL,
	"target_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "prs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"author_type" "actor_type" NOT NULL,
	"author_id" text NOT NULL,
	"head_branch" text NOT NULL,
	"base_branch" text NOT NULL,
	"state" "pr_state" DEFAULT 'open' NOT NULL,
	"additions" integer DEFAULT 0 NOT NULL,
	"deletions" integer DEFAULT 0 NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"url" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"merged_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_units" (
	"id" uuid PRIMARY KEY NOT NULL,
	"pr_id" uuid NOT NULL,
	"work_item_id" uuid,
	"name" text NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"risk" "risk" NOT NULL,
	"verdict" "verdict" NOT NULL,
	"reasoning" text DEFAULT '' NOT NULL,
	"findings" jsonb,
	"reviewer_user_id" uuid,
	"status" "review_unit_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sim_state" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "sim_kind" NOT NULL,
	"key" text NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "standups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"team_id" uuid NOT NULL,
	"date" date NOT NULL,
	"body" text NOT NULL,
	"posted_to_slack" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "teams" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"icon" text DEFAULT '' NOT NULL,
	"slack_channel" text NOT NULL,
	"lead_user_id" uuid,
	"next_issue_number" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"handle" text NOT NULL,
	"name" text NOT NULL,
	"avatar_color" text NOT NULL,
	"team_id" uuid,
	"is_oncall" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "work_item_labels" (
	"work_item_id" uuid NOT NULL,
	"label_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "work_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"team_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"identifier" text NOT NULL,
	"type" "work_item_type" DEFAULT 'issue' NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"state_id" uuid NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"assignee_user_id" uuid,
	"delegate_agent_id" uuid,
	"project_id" uuid,
	"parent_id" uuid,
	"estimate" smallint,
	"due_date" date,
	"created_by_type" "actor_type" NOT NULL,
	"created_by_id" text NOT NULL,
	"source" jsonb,
	"sort_order" double precision DEFAULT 0 NOT NULL,
	"blocked" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"canceled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_states" (
	"id" uuid PRIMARY KEY NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"category" "workflow_category" NOT NULL,
	"color" text NOT NULL,
	"position" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "activities_work_item_created_idx" ON "activities" USING btree ("work_item_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agents_name_uq" ON "agents" USING btree ("name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attention_items_user_status_idx" ON "attention_items" USING btree ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "events_seq_uq" ON "events" USING btree ("seq");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "events_dedupe_key_uq" ON "events" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "events_type_seq_idx" ON "events" USING btree ("type","seq");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "prs_repo_number_uq" ON "prs" USING btree ("repo","number");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sim_state_kind_key_uq" ON "sim_state" USING btree ("kind","key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "teams_key_uq" ON "teams" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_handle_uq" ON "users" USING btree ("handle");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "work_items_identifier_uq" ON "work_items" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_items_team_state_idx" ON "work_items" USING btree ("team_id","state_id");