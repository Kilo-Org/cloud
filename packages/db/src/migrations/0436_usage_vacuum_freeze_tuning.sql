-- Freeze usage rows soon after insert, and throttle vacuums that would otherwise freeze a backlog all
-- at once. With the server default vacuum_freeze_min_age (50M XIDs), routine vacuums only mark new
-- pages all-visible. The pages are frozen later, by an aggressive vacuum (at vacuum_freeze_table_age)
-- or an anti-wraparound one (at autovacuum_freeze_max_age) that rewrites every unfrozen page at once
-- and WAL-logs a full image of each. On these tables that is a day or more of inserts, and the WAL
-- comes out faster than the cross-region read replica receives it.
--
-- autovacuum_freeze_min_age = 0 lets each routine vacuum freeze the pages it marks all-visible,
-- while they are recent and usually still in shared buffers. Both tables are append-mostly, so
-- freezing early rarely wastes work. It shrinks the later aggressive pass rather than removing it:
-- that pass still freezes what routine vacuums could not.
--
-- autovacuum_vacuum_cost_delay = 20 (ms) limits a vacuum to about 4 MB/s of newly dirtied pages with
-- the default cost limit. Each dirtied page costs at most one full-page image of WAL per checkpoint,
-- so this roughly bounds the WAL a freeze pass writes. Workers with per-table cost settings are not
-- balanced against each other, so three at once could reach about 12 MB/s. It matters most for the
-- first vacuum of microdollar_usage_metadata after this migration, which is aggressive because the
-- table is already past vacuum_freeze_table_age.
--
-- microdollar_usage_metadata also gets the insert-triggered vacuum that 0384 gave microdollar_usage,
-- so its routine vacuums run often enough to freeze in small steps.
--
-- Storage parameters take SHARE UPDATE EXCLUSIVE, which does not conflict with reads or writes but
-- waits for a running vacuum of the table. A routine autovacuum cancels itself for the waiter; an
-- anti-wraparound one does not. Wait briefly and retry, and fail the migration if the table stays
-- locked, as in 0384; a retried deploy applies it once the vacuum finishes.
--
-- Drizzle runs all pending migrations in one transaction. This gets its own transaction, as in 0426,
-- so it neither holds earlier migrations' locks while it waits nor keeps its own locks until later
-- migrations finish. A table that already has every option takes no lock, so a retried deploy or a
-- run by hand before the deploy is safe.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	target record;
	attempt int;
BEGIN
	FOR target IN
		SELECT * FROM (VALUES
			(
				'microdollar_usage',
				ARRAY['autovacuum_freeze_min_age=0', 'autovacuum_vacuum_cost_delay=20']
			),
			(
				'microdollar_usage_metadata',
				ARRAY[
					'autovacuum_vacuum_insert_scale_factor=0',
					'autovacuum_vacuum_insert_threshold=500000',
					'autovacuum_freeze_min_age=0',
					'autovacuum_vacuum_cost_delay=20'
				]
			)
		) AS t(relname, options)
	LOOP
		IF to_regclass(format('public.%I', target.relname)) IS NULL THEN
			RAISE EXCEPTION 'public.% does not exist', target.relname;
		END IF;

		CONTINUE WHEN (
			SELECT coalesce(reloptions, '{}') @> target.options
			FROM pg_class
			WHERE oid = to_regclass(format('public.%I', target.relname))
		);

		attempt := 0;
		LOOP
			BEGIN
				EXECUTE format(
					'ALTER TABLE public.%I SET (%s)',
					target.relname,
					array_to_string(target.options, ', ')
				);
				EXIT;
			EXCEPTION WHEN lock_not_available THEN
				attempt := attempt + 1;
				IF attempt >= 5 THEN
					RAISE;
				END IF;
				PERFORM pg_sleep(1);
			END;
		END LOOP;
	END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
