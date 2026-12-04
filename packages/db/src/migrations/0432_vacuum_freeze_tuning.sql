-- Freeze rows soon after insert, and throttle vacuums that would otherwise freeze a backlog all at
-- once. With the server default vacuum_freeze_min_age (50M XIDs), routine vacuums only mark new
-- pages all-visible. The pages are frozen later, by an aggressive vacuum (at vacuum_freeze_table_age)
-- or an anti-wraparound one (at autovacuum_freeze_max_age). That vacuum rewrites every unfrozen page
-- at once and WAL-logs a full image of each. A finished webhook_events_v2 partition reaches the
-- anti-wraparound age about a week after its day ends, and freezing its multi-GB TOAST table writes
-- WAL faster than the cross-region read replica receives it.
--
-- autovacuum_freeze_min_age = 0 lets each routine vacuum freeze the pages it marks all-visible,
-- while they are recent and usually still in shared buffers. These tables are append-mostly, so
-- freezing early rarely wastes work. It shrinks the later aggressive pass rather than removing it:
-- that pass still freezes what routine vacuums could not.
--
-- autovacuum_vacuum_cost_delay = 20 (ms) limits a vacuum to about 4 MB/s of newly dirtied pages with
-- the default cost limit. Each dirtied page costs at most one full-page image of WAL per checkpoint,
-- so this roughly bounds the WAL a freeze pass writes. Workers with per-table cost settings are not
-- balanced against each other, so three at once could reach about 12 MB/s. It applies to the passes
-- that still have a backlog to freeze: the partitions filled before this migration, legacy
-- webhook_events, and the first vacuum of microdollar_usage_metadata, which is aggressive because the
-- table is already past vacuum_freeze_table_age.
--
-- webhook_events_v2 partitions: almost all of their size is TOAST (event payloads), so the TOAST
-- table gets a fixed insert threshold to vacuum it in small steps through the partition's day. A
-- partitioned table cannot carry storage parameters, so each partition is altered here, and
-- provisionWebhookEventPartitions creates new partitions with the same options. The
-- cleanup-webhook-events cron (tuneWebhookEventPartitions) adds them to any attached partition that
-- lacks them, which covers a partition skipped here or created by the previous deployment after this
-- ran.
--
-- microdollar_usage_metadata gets the insert-triggered vacuum that 0384 gave microdollar_usage.
--
-- Storage parameters take SHARE UPDATE EXCLUSIVE, which does not conflict with reads or writes but
-- waits for a running vacuum of the table. A routine autovacuum cancels itself for the waiter; an
-- anti-wraparound one does not. Each attempt waits briefly. The required microdollar tables go
-- first and fail the migration if they stay locked, as in 0384. A partition or legacy webhook_events
-- that stays locked is skipped with a warning, and once optional_deadline passes the remaining
-- optional tables are skipped without trying, so the block stays well inside the server
-- statement_timeout even if something holds locks on every partition. The cron repairs skipped
-- partitions. Nothing repairs legacy webhook_events; check its TOAST reloptions after the deploy.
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
	toast_oid oid;
	current_heap text[];
	current_toast text[];
	assignments text[];
	attempt int;
	max_attempts int;
	optional_deadline timestamptz := clock_timestamp() + interval '60 seconds';
	skipped int := 0;
BEGIN
	FOR target IN
		SELECT t.relname, t.heap_options, t.toast_options, t.required
		FROM (VALUES
			(
				'microdollar_usage',
				ARRAY['autovacuum_freeze_min_age=0', 'autovacuum_vacuum_cost_delay=20'],
				ARRAY[]::text[],
				true
			),
			(
				'microdollar_usage_metadata',
				ARRAY[
					'autovacuum_vacuum_insert_scale_factor=0',
					'autovacuum_vacuum_insert_threshold=500000',
					'autovacuum_freeze_min_age=0',
					'autovacuum_vacuum_cost_delay=20'
				],
				ARRAY[]::text[],
				true
			),
			(
				'webhook_events',
				ARRAY[]::text[],
				ARRAY['autovacuum_vacuum_cost_delay=20'],
				false
			)
		) AS t(relname, heap_options, toast_options, required)
		UNION ALL
		SELECT
			c.relname::text,
			ARRAY['autovacuum_freeze_min_age=0'],
			ARRAY[
				'autovacuum_freeze_min_age=0',
				'autovacuum_vacuum_insert_scale_factor=0',
				'autovacuum_vacuum_insert_threshold=20000',
				'autovacuum_vacuum_cost_delay=20'
			],
			false
		FROM pg_inherits i
		JOIN pg_class c ON c.oid = i.inhrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
		WHERE i.inhparent = to_regclass('public.webhook_events_v2') AND NOT i.inhdetachpending
		ORDER BY required DESC, relname
	LOOP
		-- Read by name: retention may drop a partition after the loop listed it.
		SELECT coalesce(c.reloptions, '{}'), c.reltoastrelid, coalesce(tc.reloptions, '{}')
		INTO current_heap, toast_oid, current_toast
		FROM pg_class c
		LEFT JOIN pg_class tc ON tc.oid = c.reltoastrelid
		WHERE c.oid = to_regclass(format('public.%I', target.relname));

		IF NOT FOUND THEN
			IF target.required THEN
				RAISE EXCEPTION 'public.% does not exist', target.relname;
			END IF;
			CONTINUE;
		END IF;

		CONTINUE WHEN current_heap @> target.heap_options
			AND (cardinality(target.toast_options) = 0 OR current_toast @> target.toast_options);

		IF NOT target.required AND clock_timestamp() > optional_deadline THEN
			skipped := skipped + 1;
			CONTINUE;
		END IF;

		IF cardinality(target.toast_options) > 0 AND toast_oid = 0 THEN
			RAISE EXCEPTION 'public.% has no TOAST table', target.relname;
		END IF;

		SELECT array_agg(option)
		INTO assignments
		FROM (
			SELECT unnest(target.heap_options) AS option
			UNION ALL
			SELECT 'toast.' || unnest(target.toast_options)
		) AS options;

		max_attempts := CASE WHEN target.required THEN 5 ELSE 2 END;
		attempt := 0;
		LOOP
			BEGIN
				EXECUTE format(
					'ALTER TABLE public.%I SET (%s)',
					target.relname,
					array_to_string(assignments, ', ')
				);
				EXIT;
			EXCEPTION
				WHEN undefined_table THEN
					IF target.required THEN
						RAISE;
					END IF;
					EXIT;
				WHEN lock_not_available THEN
					attempt := attempt + 1;
					IF attempt >= max_attempts THEN
						IF target.required THEN
							RAISE;
						END IF;
						RAISE WARNING 'skipped vacuum options on public.%: still locked after % attempts',
							target.relname, attempt;
						EXIT;
					END IF;
					PERFORM pg_sleep(1);
			END;
		END LOOP;
	END LOOP;
	IF skipped > 0 THEN
		RAISE WARNING 'skipped vacuum options on % tables: out of time', skipped;
	END IF;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
