-- Add service-account binding (bot_user_id) to uts.org_bot_keys, add
-- uts.lookup_bot_key_v2(bytea) returning bot_user_id for zero-downtime
-- rollout, and create uts.oidc_trust_policies for Workload OIDC token exchange.

SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
  v_attempt integer := 0;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE uts.org_bot_keys IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        v_attempt := v_attempt + 1;
        IF v_attempt >= 10 THEN
          RAISE;
        END IF;
        PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE uts.org_bot_keys
  ADD COLUMN IF NOT EXISTS bot_user_id text;
--> statement-breakpoint
ALTER TABLE uts.org_bot_keys
  DROP CONSTRAINT IF EXISTS org_bot_keys_bot_user_id_len_check;
--> statement-breakpoint
ALTER TABLE uts.org_bot_keys
  ADD CONSTRAINT org_bot_keys_bot_user_id_len_check
  CHECK (bot_user_id IS NULL OR (length(bot_user_id) >= 1 AND length(bot_user_id) <= 128)) NOT VALID;
--> statement-breakpoint
ALTER TABLE uts.org_bot_keys
  DROP CONSTRAINT IF EXISTS org_bot_keys_gate_pass_shape;
--> statement-breakpoint
ALTER TABLE uts.org_bot_keys
  ADD CONSTRAINT org_bot_keys_gate_pass_shape
  CHECK (gate_pass_id IS NOT NULL OR flagged_at IS NOT NULL OR revoked_at IS NOT NULL OR bot_user_id IS NOT NULL) NOT VALID;
--> statement-breakpoint
GRANT INSERT (bot_user_id) ON uts.org_bot_keys TO uts_app;
--> statement-breakpoint
GRANT SELECT (bot_user_id) ON uts.org_bot_keys TO uts_import;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.flag_bot_keys_of_deleted_account() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE uts.org_bot_keys
  SET status = 'flagged', flagged_at = now()
  WHERE created_by = OLD.id AND status = 'active' AND bot_user_id IS NULL;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.lookup_bot_key_v2(p_token_hash bytea)
RETURNS TABLE(
  bot_key_id uuid,
  org_id uuid,
  bot_user_id text,
  audience text,
  scope text,
  status text,
  valid_until timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, uts
AS $$
  SELECT
    k.id AS bot_key_id,
    k.org_id,
    k.bot_user_id,
    k.audience,
    k.scope,
    k.status,
    CASE
      WHEN k.status = 'flagged' AND k.flagged_at IS NOT NULL THEN
        LEAST(k.expires_at, k.flagged_at + interval '168 hours')
      ELSE k.expires_at
    END AS valid_until
  FROM uts.org_bot_keys k
  WHERE k.token_hash = p_token_hash
    AND k.status IN ('active', 'kept', 'flagged')
    AND k.expires_at > statement_timestamp()
    AND (
      k.status IN ('active', 'kept')
      OR (k.flagged_at IS NOT NULL AND k.flagged_at + interval '168 hours' > statement_timestamp())
    );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.lookup_bot_key_v2(bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.lookup_bot_key_v2(bytea) TO uts_pat;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS uts.oidc_trust_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  bot_user_id text NOT NULL CHECK (length(bot_user_id) >= 1 AND length(bot_user_id) <= 128),
  name text NOT NULL CHECK (length(name) >= 1 AND length(name) <= 100),
  issuer text NOT NULL CHECK (length(issuer) >= 8 AND length(issuer) <= 512),
  audience text CHECK (audience IS NULL OR (length(audience) >= 1 AND length(audience) <= 512)),
  subject_pattern text NOT NULL CHECK (length(subject_pattern) >= 1 AND length(subject_pattern) <= 255),
  extra_claims jsonb NOT NULL DEFAULT '{}'::jsonb,
  max_ttl_seconds integer NOT NULL DEFAULT 600 CHECK (max_ttl_seconds >= 60 AND max_ttl_seconds <= 3600),
  created_by text NOT NULL CHECK (length(created_by) >= 1 AND length(created_by) <= 128),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text CHECK (revoked_by IS NULL OR (length(revoked_by) >= 1 AND length(revoked_by) <= 128)),
  last_used_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  CONSTRAINT oidc_trust_policies_revocation_shape_check CHECK (
    (status = 'active' AND revoked_at IS NULL AND revoked_by IS NULL)
    OR (status = 'revoked' AND revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_oidc_trust_policy_revocation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, uts
AS $$
BEGIN
  IF OLD.status = 'revoked' THEN
    IF NEW.status <> 'revoked'
      OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
      OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
    THEN
      RAISE EXCEPTION 'revoked oidc_trust_policies row cannot be reopened or altered'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS oidc_trust_policies_monotonic_revocation ON uts.oidc_trust_policies;
--> statement-breakpoint
CREATE TRIGGER oidc_trust_policies_monotonic_revocation
  BEFORE UPDATE OF status, revoked_at, revoked_by ON uts.oidc_trust_policies
  FOR EACH ROW
  EXECUTE FUNCTION uts.guard_oidc_trust_policy_revocation();
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS oidc_trust_policies_org_bot_active_idx
  ON uts.oidc_trust_policies (org_id, bot_user_id)
  WHERE status = 'active';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS oidc_trust_policies_bot_issuer_active_idx
  ON uts.oidc_trust_policies (bot_user_id, issuer)
  WHERE status = 'active';
--> statement-breakpoint
GRANT SELECT ON uts.oidc_trust_policies TO uts_app;
--> statement-breakpoint
GRANT INSERT (
  org_id,
  bot_user_id,
  name,
  issuer,
  audience,
  subject_pattern,
  extra_claims,
  max_ttl_seconds,
  created_by
) ON uts.oidc_trust_policies TO uts_app;
--> statement-breakpoint
GRANT UPDATE (status, revoked_at, revoked_by, last_used_at) ON uts.oidc_trust_policies TO uts_app;
--> statement-breakpoint
RESET ROLE;
