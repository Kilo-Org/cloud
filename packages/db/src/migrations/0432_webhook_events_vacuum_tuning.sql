-- Freeze webhook event payloads soon after insert, and throttle vacuums that would otherwise freeze
-- a backlog all at once. With the server default vacuum_freeze_min_age (50M XIDs), routine vacuums
-- only mark new pages all-visible. The pages are frozen later, by an anti-wraparound vacuum (at
-- autovacuum_freeze_max_age) that rewrites every unfrozen page at once and WAL-logs a full image of
-- each. A finished webhook_events_v2 partition reaches that age about a week after its day ends, and
-- freezing its multi-GB TOAST table writes WAL faster than the cross-region read replica receives it.
--
-- autovacuum_freeze_min_age = 0 lets each routine vacuum freeze the pages it marks all-visible,
-- while they are recent and usually still in shared buffers. Payload rows are inserted and later
-- dropped with their partition, never updated, so freezing early rarely wastes work. It shrinks the
-- later anti-wraparound pass rather than removing it: that pass still freezes what routine vacuums
-- could not.
--
-- autovacuum_vacuum_cost_delay = 20 (ms) limits a vacuum to about 4 MB/s of newly dirtied pages with
-- the default cost limit. Each dirtied page costs at most one full-page image of WAL per checkpoint,
-- so this roughly bounds the WAL a freeze pass writes. Workers with per-table cost settings are not
-- balanced against each other, so three at once could reach about 12 MB/s. It matters most for the
-- passes that still have a backlog to freeze: the partitions filled before this migration, and
-- legacy webhook_events.
--
-- webhook_events_v2 partitions: almost all of their size is TOAST (event payloads), so the TOAST
-- table gets a fixed insert threshold to vacuum it in small steps through the partition's day. A
-- partitioned table cannot carry storage parameters, so each partition is altered here, and
-- provisionWebhookEventPartitions creates new partitions with the same options. The
-- cleanup-webhook-events cron (tuneWebhookEventPartitions) adds them to any attached partition that
-- lacks them, which covers a partition skipped here or created by the previous deployment after this
-- ran.
--
-- Storage parameters take SHARE UPDATE EXCLUSIVE, which does not conflict with reads or writes but
-- waits for a running vacuum of the table. A routine autovacuum cancels itself for the waiter; an
-- anti-wraparound one does not. A table that stays locked is skipped with a warning instead of
-- failing the deploy: the vacuum holding the lock is usually the freeze pass these options exist to
-- spread out. Once optional_deadline passes, the remaining tables are skipped without trying, so the
-- block stays well inside the server statement_timeout even if something holds locks on every
-- partition. The cron repairs skipped partitions. Nothing repairs legacy webhook_events; check its
-- TOAST reloptions after the deploy.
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
	deadline timestamptz := clock_timestamp() + interval '60 seconds';
	skipped int := 0;
BEGIN
	FOR target IN
		SELECT 'webhook_events' AS relname,
			ARRAY[]::text[] AS heap_options,
			ARRAY['autovacuum_vacuum_cost_delay=20'] AS toast_options
		UNION ALL
		SELECT
			c.relname::text,
			ARRAY['autovacuum_freeze_min_age=0'],
			ARRAY[
				'autovacuum_freeze_min_age=0',
				'autovacuum_vacuum_insert_scale_factor=0',
				'autovacuum_vacuum_insert_threshold=20000',
				'autovacuum_vacuum_cost_delay=20'
			]
		FROM pg_inherits i
		JOIN pg_class c ON c.oid = i.inhrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
		WHERE i.inhparent = to_regclass('public.webhook_events_v2') AND NOT i.inhdetachpending
		ORDER BY relname
	LOOP
		-- Read by name: retention may drop a partition after the loop listed it.
		SELECT coalesce(c.reloptions, '{}'), c.reltoastrelid, coalesce(tc.reloptions, '{}')
		INTO current_heap, toast_oid, current_toast
		FROM pg_class c
		LEFT JOIN pg_class tc ON tc.oid = c.reltoastrelid
		WHERE c.oid = to_regclass(format('public.%I', target.relname));

		CONTINUE WHEN NOT FOUND;
		CONTINUE WHEN current_heap @> target.heap_options AND current_toast @> target.toast_options;

		IF clock_timestamp() > deadline THEN
			skipped := skipped + 1;
			CONTINUE;
		END IF;

		IF toast_oid = 0 THEN
			RAISE EXCEPTION 'public.% has no TOAST table', target.relname;
		END IF;

		SELECT array_agg(option)
		INTO assignments
		FROM (
			SELECT unnest(target.heap_options) AS option
			UNION ALL
			SELECT 'toast.' || unnest(target.toast_options)
		) AS options;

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
					EXIT;
				WHEN lock_not_available THEN
					attempt := attempt + 1;
					IF attempt >= 2 THEN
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
