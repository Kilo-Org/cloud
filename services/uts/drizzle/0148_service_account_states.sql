SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Managed organization service accounts live in Web and have no `uts.accounts` row. Their
-- subject lifecycle still needs a durable block state and source-version high-water mark, and
-- the feed progress guard admits an unblock only for an active service account recorded here.
CREATE TABLE "uts"."service_account_states" (
	"subject" text PRIMARY KEY NOT NULL,
	"status" "uts"."account_status" DEFAULT 'active'::uts.account_status NOT NULL,
	"status_version" bigint DEFAULT 0 NOT NULL,
	"blocked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_account_states_subject_check" CHECK (((length(subject) >= 1) AND (length(subject) <= 255) AND (subject ~~ 'bot-sa-%'::text))),
	CONSTRAINT "service_account_states_status_shape" CHECK (((status = 'blocked'::uts.account_status) = (blocked_at IS NOT NULL))),
	CONSTRAINT "service_account_states_status_version_check" CHECK (((status_version >= 0) AND (status_version <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
GRANT SELECT ON uts.service_account_states TO uts_app;
--> statement-breakpoint
GRANT INSERT (subject, status, status_version, blocked_at, updated_at)
  ON uts.service_account_states TO uts_app;
--> statement-breakpoint
GRANT UPDATE (status, status_version, blocked_at, updated_at)
  ON uts.service_account_states TO uts_app;
--> statement-breakpoint

-- Seed the lifecycle state for service accounts that were already operated before this table
-- existed. The latest subject operation gives the version high-water mark, and a live block that
-- no newer unblock superseded keeps the cooldown timestamp.
WITH versions AS (
  SELECT target AS subject, max(source_version) AS version
  FROM uts.subject_operations
  WHERE operation IN ('revoke', 'unblock')
    AND starts_with(target, 'bot-sa-')
  GROUP BY target
)
INSERT INTO uts.service_account_states (subject, status, blocked_at, status_version, updated_at)
SELECT versions.subject, 'active', NULL, versions.version, now()
FROM versions
ON CONFLICT (subject) DO NOTHING;
--> statement-breakpoint
WITH blocked AS (
  SELECT b.subject_id AS subject, max(b.revoked_at) AS blocked_at
  FROM uts.revocations AS b
  WHERE b.kind = 'blocked_account'
    AND starts_with(b.subject_id, 'bot-sa-')
    AND b.feed_expires_at > now()
    AND NOT EXISTS (
      SELECT 1 FROM uts.revocations AS u
      WHERE u.kind = 'unblocked_account'
        AND u.subject_id = b.subject_id
        AND u.feed_expires_at > now()
        AND u.revoked_at >= b.revoked_at
    )
  GROUP BY b.subject_id
), versions AS (
  SELECT target AS subject, max(source_version) AS version
  FROM uts.subject_operations
  WHERE operation IN ('revoke', 'unblock')
    AND starts_with(target, 'bot-sa-')
  GROUP BY target
)
INSERT INTO uts.service_account_states (subject, status, blocked_at, status_version, updated_at)
SELECT blocked.subject, 'blocked', blocked.blocked_at,
  coalesce(versions.version, 0), now()
FROM blocked
LEFT JOIN versions ON versions.subject = blocked.subject
ON CONFLICT (subject) DO UPDATE SET
  status = 'blocked',
  blocked_at = excluded.blocked_at,
  status_version = greatest(uts.service_account_states.status_version, excluded.status_version),
  updated_at = now();
--> statement-breakpoint

-- An unblock is still refused unless its subject is active: either an active `uts.accounts` row
-- or an active state row for a service account that has no account row.
CREATE OR REPLACE FUNCTION uts.guard_revocation_progress() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT isfinite(NEW.feed_expires_at)
    OR NEW.feed_expires_at < '1970-01-01T00:00:00.001Z'::timestamptz
    OR NEW.feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz
    OR (
      NEW.revoked_before IS NOT NULL
      AND (
        NOT isfinite(NEW.revoked_before)
        OR NEW.revoked_before < '1970-01-01T00:00:00.001Z'::timestamptz
        OR NEW.revoked_before > '9999-12-31T23:59:58Z'::timestamptz
      )
    )
  THEN
    RAISE EXCEPTION 'revocation timestamps must be finite positive timestamps' USING ERRCODE = '23514';
  END IF;
  IF NEW.revoked_before > NEW.revoked_at + interval '5 minutes'
    OR NEW.feed_expires_at > NEW.revoked_at + interval '48 hours'
  THEN
    RAISE EXCEPTION 'revocation timestamps exceed the permitted bounds' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'unblocked_account'
    AND NOT EXISTS (
      SELECT 1 FROM uts.accounts
      WHERE id = NEW.subject_id AND status = 'active'
      FOR SHARE NOWAIT
    )
    AND (
      EXISTS (
        SELECT 1 FROM uts.accounts
        WHERE id = NEW.subject_id
        FOR SHARE NOWAIT
      )
      OR NOT EXISTS (
        SELECT 1 FROM uts.service_account_states
        WHERE subject = NEW.subject_id AND status = 'active'
        FOR SHARE NOWAIT
      )
    )
  THEN
    RAISE EXCEPTION 'cannot publish an unblock for an inactive account' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.revoked_before < OLD.revoked_before OR (
      NEW.feed_expires_at < OLD.feed_expires_at AND NOT (
        NEW.kind = 'blocked_account'
        AND NEW.feed_expires_at = now() + interval '10 minutes'
        AND EXISTS (
          SELECT 1 FROM uts.revocations AS unblock
          WHERE unblock.kind = 'unblocked_account' AND unblock.subject_id = OLD.subject_id
            AND unblock.revoked_at = now() AND unblock.feed_expires_at > NEW.feed_expires_at
        )
      )
    )
  ) THEN
    RAISE EXCEPTION 'revocation cutoff and expiry must not regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
RESET ROLE;
