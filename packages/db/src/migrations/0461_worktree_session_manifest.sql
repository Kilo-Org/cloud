-- A failed concurrent index build commits every earlier transaction without recording the
-- migration, so each step below must survive a retry. The first transaction holds only the new
-- table, its indexes and its foreign keys, so one created object marks that all of it applied.
DO $$
BEGIN
	IF to_regclass('public.shared_cloud_agent_sessions') IS NULL THEN
CREATE TABLE "shared_cloud_agent_sessions" (
	"public_id" uuid PRIMARY KEY NOT NULL,
	"kilo_user_id" text NOT NULL,
	"organization_id" uuid,
	"session_id" text NOT NULL,
	"cloud_agent_session_id" text NOT NULL,
	"snapshot_at" timestamp with time zone,
	"include_new_messages" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
ALTER TABLE "shared_cloud_agent_sessions" ADD CONSTRAINT "shared_cloud_agent_sessions_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "shared_cloud_agent_sessions" ADD CONSTRAINT "shared_cloud_agent_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.cloud_agent_worktrees')
			AND attname = 'session_manifest'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "cloud_agent_worktrees" ADD COLUMN "session_manifest" jsonb DEFAULT '[]'::jsonb NOT NULL;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- A completed tombstone must prove the workspace has no members left. A plain ADD CONSTRAINT
-- scans the populated table while it holds ACCESS EXCLUSIVE, which blocks every worktree read and
-- write for the length of the scan. Add the replacement as NOT VALID in its own transaction, then
-- validate it under SHARE UPDATE EXCLUSIVE, which does not block normal traffic.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.cloud_agent_worktrees')
			AND conname = 'cloud_agent_worktrees_deletion_check'
			AND position('session_manifest' in pg_get_constraintdef(oid)) > 0
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "cloud_agent_worktrees" DROP CONSTRAINT IF EXISTS "cloud_agent_worktrees_deletion_check";
			ALTER TABLE "cloud_agent_worktrees" ADD CONSTRAINT "cloud_agent_worktrees_deletion_check" CHECK ("cloud_agent_worktrees"."deletion_completed_at" IS NULL OR ("cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."name" IS NULL AND "cloud_agent_worktrees"."deletion_manifest" IS NULL AND "cloud_agent_worktrees"."runtime_locations" = '[]'::jsonb AND "cloud_agent_worktrees"."session_manifest" = '[]'::jsonb)) NOT VALID;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- The validating scan may outlast the server default statement_timeout, so lift it here. Waiting
-- for SHARE UPDATE EXCLUSIVE does not queue reads or writes behind this transaction, so the lock
-- wait can be longer than for the ACCESS EXCLUSIVE steps. The longer wait lets PostgreSQL cancel
-- an autovacuum that holds the lock (after deadlock_timeout) before this attempt gives up.
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.cloud_agent_worktrees')
			AND conname = 'cloud_agent_worktrees_deletion_check'
			AND position('session_manifest' in pg_get_constraintdef(oid)) > 0
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "cloud_agent_worktrees" VALIDATE CONSTRAINT "cloud_agent_worktrees_deletion_check";
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- A todo link names a session that can live in Session Sync only, so it no longer references the
-- PostgreSQL session row. Link rows for a deleted session are invisible to the reader's inner join.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.todo_item_sessions')
			AND conname = 'todo_item_sessions_session_id_kilo_user_id_fk'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "todo_item_sessions" DROP CONSTRAINT "todo_item_sessions_session_id_kilo_user_id_fk";
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
-- A cancelled build leaves an INVALID index under its name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "IDX_shared_cloud_agent_sessions_user_session";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_shared_cloud_agent_sessions_user_session" ON "shared_cloud_agent_sessions" USING btree ("kilo_user_id","session_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_shared_cloud_agent_sessions_cloud_agent_session_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_shared_cloud_agent_sessions_cloud_agent_session_id" ON "shared_cloud_agent_sessions" USING btree ("cloud_agent_session_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
