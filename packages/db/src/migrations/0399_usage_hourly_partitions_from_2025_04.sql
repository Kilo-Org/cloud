-- Hand-written: Drizzle cannot express partitions. Creates the monthly `usage_hourly` partitions
-- for 2025-04 through 2026-10, so the rollup can backfill from `USAGE_HOURLY_START`. Bounds carry
-- an explicit +00 because a bare date is read in the session time zone.
--
-- CREATE TABLE ... PARTITION OF takes an ACCESS EXCLUSIVE lock on `usage_hourly`, which the rollup
-- and the dashboard read and write. The lock is held only while this short transaction runs, but
-- the request queues behind a long-running reader and then blocks everything behind it. Each
-- month therefore takes the lock with a short wait and retries inside the block: a failed attempt
-- releases its request, so traffic is never blocked for longer than the timeout. Existing
-- partitions are skipped without taking the lock, so a retry of this migration is a no-op.
DO $$
DECLARE
	partition_start date;
	partition_end date;
	partition_name text;
	attempt int;
BEGIN
	PERFORM set_config('lock_timeout', '1s', true);
	FOR partition_start IN
		SELECT month::date FROM generate_series('2025-04-01'::timestamp, '2026-10-01'::timestamp, interval '1 month') AS month
	LOOP
		partition_end := (partition_start + interval '1 month')::date;
		partition_name := 'usage_hourly_' || to_char(partition_start, 'YYYY_MM');
		IF to_regclass(format('public.%I', partition_name)) IS NOT NULL THEN
			CONTINUE;
		END IF;
		attempt := 0;
		LOOP
			BEGIN
				EXECUTE format(
					'CREATE TABLE IF NOT EXISTS %I PARTITION OF "usage_hourly" FOR VALUES FROM (%L) TO (%L)',
					partition_name,
					partition_start::text || ' 00:00:00+00',
					partition_end::text || ' 00:00:00+00'
				);
				EXIT;
			EXCEPTION WHEN lock_not_available THEN
				attempt := attempt + 1;
				IF attempt >= 10 THEN
					RAISE;
				END IF;
				PERFORM pg_sleep(least(attempt, 5));
			END;
		END LOOP;
	END LOOP;
END $$;
