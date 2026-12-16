SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Acquire ACCESS EXCLUSIVE on org_bot_keys with bounded NOWAIT retries so live bot-key lookups
-- never queue behind DDL. Plain `text` avoids a PG 17 domain-coercion heap rewrite.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.org_bot_keys IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- Add nullable bot_user_id to uts.org_bot_keys for zero-downtime expand-and-contract binding to
-- organization service accounts (`bot-sa-<uuid>`).
ALTER TABLE uts.org_bot_keys ADD COLUMN bot_user_id text;
--> statement-breakpoint

GRANT SELECT (bot_user_id) ON uts.org_bot_keys TO uts_app, uts_import;
--> statement-breakpoint
GRANT INSERT (bot_user_id) ON uts.org_bot_keys TO uts_app;
--> statement-breakpoint

-- Expanded bot-key lookup returning `bot_user_id` alongside existing fields.
-- `uts.lookup_bot_key(bytea)` stays live unchanged during rollout.
CREATE FUNCTION uts.lookup_bot_key_v2(p_token_hash bytea)
RETURNS TABLE (
  bot_key_id uuid,
  org_id uuid,
  bot_user_id text,
  audience text,
  scope text,
  status uts.bot_key_status,
  valid_until timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    key.id,
    key.org_id,
    key.bot_user_id,
    key.audience,
    key.scope,
    key.status,
    CASE
      WHEN key.status = 'flagged'
        THEN LEAST(key.expires_at, key.flagged_at + interval '168 hours')
      ELSE key.expires_at
    END AS valid_until
  FROM uts.org_bot_keys AS key
  WHERE key.token_hash = $1
    AND (
      (key.status IN ('active', 'kept') AND key.expires_at > statement_timestamp())
      OR (
        key.status = 'flagged'
        AND key.expires_at > statement_timestamp()
        AND key.flagged_at > statement_timestamp() - interval '168 hours'
      )
    )
$$;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION uts.lookup_bot_key_v2(bytea) TO uts_pat;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.lookup_bot_key_v2(bytea) FROM PUBLIC;
--> statement-breakpoint

-- Workload OIDC trust policies bound to organization service accounts.
CREATE TABLE uts.oidc_trust_policies (
  id uuid PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  bot_user_id text NOT NULL,
  name text NOT NULL CHECK (length(name) >= 1 AND length(name) <= 100),
  issuer text NOT NULL CHECK (length(issuer) >= 8 AND length(issuer) <= 512),
  audience text CHECK (audience IS NULL OR (length(audience) >= 1 AND length(audience) <= 512)),
  subject_pattern text NOT NULL CHECK (length(subject_pattern) >= 1 AND length(subject_pattern) <= 255),
  extra_claims jsonb NOT NULL DEFAULT '{}'::jsonb,
  max_ttl_seconds integer NOT NULL DEFAULT 600 CHECK (max_ttl_seconds >= 60 AND max_ttl_seconds <= 3600),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text,
  last_used_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked'))
);
--> statement-breakpoint

CREATE INDEX oidc_trust_policies_org_bot_active_idx
  ON uts.oidc_trust_policies (org_id, bot_user_id)
  WHERE status = 'active';
--> statement-breakpoint

CREATE INDEX oidc_trust_policies_bot_issuer_active_idx
  ON uts.oidc_trust_policies (bot_user_id, issuer)
  WHERE status = 'active';
--> statement-breakpoint

GRANT SELECT, INSERT ON uts.oidc_trust_policies TO uts_app;
--> statement-breakpoint
GRANT UPDATE (status, revoked_at, revoked_by, last_used_at) ON uts.oidc_trust_policies TO uts_app;
