-- Autovacuum trailing-page truncation is the suspected cause of the replica replay lock on
-- organizations, not a confirmed incident finding: the primary logs have no direct autovacuum
-- line for the affected windows. Truncation takes an ACCESS EXCLUSIVE lock on organizations. On a
-- read replica, WAL replay can hold that lock while a snapshot recovery conflict waits for open
-- snapshots, so reads on organizations queue behind it. If a replay-lock burst recurs after this
-- change, another operation would then be holding the lock. vacuum_truncate = false disables only
-- that truncation step; ordinary vacuum and autovacuum stay enabled, so dead-tuple cleanup and
-- freezing still run.
--
-- Trailing empty pages stay on disk until reclaimed. Run VACUUM (TRUNCATE) manually during low
-- traffic when the table size needs it; VACUUM (TRUNCATE TRUE) can recreate the same replay lock,
-- so watch replicas while it runs.
--
-- Drizzle cannot declare table storage parameters, so this is a custom migration.
-- Storage parameters take SHARE UPDATE EXCLUSIVE, which does not conflict with reads or writes
-- but does wait for a running vacuum of the table. Wait briefly and retry instead of queueing.
--
-- Drizzle runs all pending migrations in one transaction. This gets its own transaction, as in
-- 0436, so it neither holds earlier migrations' locks while it waits nor keeps its own locks until
-- later migrations finish. A table that already has the option takes no lock, so a retried deploy
-- or a run by hand before the deploy is safe.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF (
		SELECT coalesce(reloptions, '{}') @> ARRAY['vacuum_truncate=false']
		FROM pg_class
		WHERE oid = to_regclass('public.organizations')
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "organizations" SET (vacuum_truncate = false);
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
