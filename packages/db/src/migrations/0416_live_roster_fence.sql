SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "cli_sessions_v2" ADD COLUMN "live_roster_fence" uuid;--> statement-breakpoint
ALTER TABLE "cli_sessions_v2" ALTER COLUMN "live_roster_fence" SET DEFAULT pg_catalog.gen_random_uuid();--> statement-breakpoint
ALTER TABLE "cli_sessions_v2" ADD COLUMN "live_roster_claim_incarnation" text;--> statement-breakpoint
ALTER TABLE "cli_sessions_v2" ADD COLUMN "live_roster_claim_fence" uuid;--> statement-breakpoint
ALTER TABLE "cli_sessions_v2" ADD COLUMN "live_roster_lease_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "cli_sessions_v2_live_roster_fence"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."live_roster_fence" := pg_catalog.gen_random_uuid();
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "cli_sessions_v2_live_roster_fence_trigger"
  BEFORE UPDATE OF "kilo_user_id","organization_id","parent_session_id","cloud_agent_session_scope_id","cloud_agent_worktree_id"
  ON "cli_sessions_v2"
  FOR EACH ROW
  WHEN (
    NEW."kilo_user_id" IS DISTINCT FROM OLD."kilo_user_id"
    OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
    OR NEW."parent_session_id" IS DISTINCT FROM OLD."parent_session_id"
    OR NEW."cloud_agent_session_scope_id" IS DISTINCT FROM OLD."cloud_agent_session_scope_id"
    OR NEW."cloud_agent_worktree_id" IS DISTINCT FROM OLD."cloud_agent_worktree_id"
  )
  EXECUTE FUNCTION "cli_sessions_v2_live_roster_fence"();--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
