-- Runtime Session Ingest tokens (`@kilocode/uts-contracts`, `session-ingest-runtime.ts`). A runtime
-- writer's Session Ingest token comes only from a live parent lease bound to one root session: a
-- Cloud Agent worktree runtime grant, a bot or automation runtime lease, or a runtime delegation.
-- Each parent kind registers its lease here in the statement that issues it and ends it in the
-- statement that ends it; the mint reads only this table, so every kind is checked the same way.
--
-- * `uts.register_session_ingest_runtime_parent` records a parent once. A replay with the same
--   binding is accepted and keeps the first expiry; another binding for the same id is refused.
-- * `uts.end_session_ingest_runtime_parent` ends a parent and records its id on the revocation
--   feed, so verifiers refuse the tokens already minted from it (`sid`).
-- * `uts.mint_session_ingest_runtime_token` is the app login's one way in: it answers the token id
--   and lifetime, or why the parent does not mint.
-- * `uts.maintain_session_ingest_runtime_parents` removes expired parents (minute cron).

SET LOCAL ROLE uts_owner;

ALTER TYPE uts.revocation_kind ADD VALUE 'runtime_lease';

CREATE TABLE uts.session_ingest_runtime_parents (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('worktree_runtime', 'bot_lease', 'runtime_delegation')),
  environment text NOT NULL CHECK (environment IN ('production', 'staging', 'development')),
  account_id uts.account_id NOT NULL REFERENCES uts.accounts (id) ON DELETE CASCADE,
  org_id uuid,
  root_session_id text NOT NULL CHECK (root_session_id ~ '^ses_[A-Za-z0-9]{26}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  CONSTRAINT session_ingest_runtime_parents_lifetime CHECK (expires_at > created_at)
);
CREATE INDEX session_ingest_runtime_parents_expiry_idx
  ON uts.session_ingest_runtime_parents (expires_at);
CREATE INDEX session_ingest_runtime_parents_account_idx
  ON uts.session_ingest_runtime_parents (account_id);

CREATE FUNCTION uts.register_session_ingest_runtime_parent(
  p_kind text,
  p_id uuid,
  p_environment text,
  p_account_id text,
  p_org_id uuid,
  p_root_session_id text,
  p_expires_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held uts.session_ingest_runtime_parents;
BEGIN
  PERFORM uts.require_inputs(
    'uts.register_session_ingest_runtime_parent',
    num_nulls(p_kind, p_id, p_environment, p_account_id, p_root_session_id, p_expires_at) = 0
  );
  INSERT INTO uts.session_ingest_runtime_parents (
    id, kind, environment, account_id, org_id, root_session_id, expires_at
  ) VALUES (p_id, p_kind, p_environment, p_account_id, p_org_id, p_root_session_id, p_expires_at)
  ON CONFLICT (id) DO NOTHING;
  SELECT * INTO STRICT held FROM uts.session_ingest_runtime_parents WHERE id = p_id;
  RETURN held.kind = p_kind
    AND held.environment = p_environment
    AND held.account_id = p_account_id
    AND held.org_id IS NOT DISTINCT FROM p_org_id
    AND held.root_session_id = p_root_session_id
    AND held.ended_at IS NULL;
END
$$;

CREATE FUNCTION uts.end_session_ingest_runtime_parent(p_id uuid) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ended_expiry timestamptz;
BEGIN
  UPDATE uts.session_ingest_runtime_parents SET ended_at = now()
  WHERE id = p_id AND ended_at IS NULL
  RETURNING expires_at INTO ended_expiry;
  IF FOUND THEN
    -- Past the parent's expiry plus the feed margin, no token minted from it is still valid.
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES (
      'runtime_lease'::text::uts.revocation_kind,
      p_id::text,
      greatest(ended_expiry, now()) + interval '10 minutes'
    )
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  END IF;
END
$$;

-- Outcomes: `issued` with a fresh token id and the token's lifetime (at most the requested
-- maximum and never past the parent's expiry); otherwise `unknown_parent`, `parent_ended`
-- (ended or expired), `binding_mismatch` (another workload, environment, root session or
-- organization), `account_inactive` (blocked, or revoked after the parent was issued) or
-- `membership_denied` (no longer an active member of the parent's organization).
CREATE FUNCTION uts.mint_session_ingest_runtime_token(
  p_environment text,
  p_actor text,
  p_parent_id uuid,
  p_root_session_id text,
  p_org_id uuid,
  p_max_lifetime_seconds integer
) RETURNS TABLE (outcome text, token_id uuid, account_id text, lifetime_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  parent uts.session_ingest_runtime_parents;
  account_state uts.account_status;
  membership_state uts.membership_status;
BEGIN
  PERFORM uts.require_inputs(
    'uts.mint_session_ingest_runtime_token',
    num_nulls(p_environment, p_actor, p_parent_id, p_root_session_id, p_max_lifetime_seconds) = 0
  );
  IF p_max_lifetime_seconds NOT BETWEEN 1 AND 300 THEN
    RAISE EXCEPTION 'a runtime Session Ingest token lives 1 to 300 seconds' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO parent FROM uts.session_ingest_runtime_parents AS held
  WHERE held.id = p_parent_id FOR SHARE;
  IF NOT FOUND THEN
    outcome := 'unknown_parent';
    RETURN NEXT;
    RETURN;
  END IF;
  IF parent.ended_at IS NOT NULL OR parent.expires_at <= clock_timestamp() THEN
    outcome := 'parent_ended';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_actor IS DISTINCT FROM 'cloud-agent-next'
    OR parent.environment IS DISTINCT FROM p_environment
    OR parent.root_session_id IS DISTINCT FROM p_root_session_id
    OR parent.org_id IS DISTINCT FROM p_org_id
  THEN
    outcome := 'binding_mismatch';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT account.status INTO account_state FROM uts.accounts AS account
  WHERE account.id = parent.account_id FOR SHARE;
  IF account_state IS DISTINCT FROM 'active'
    OR uts.subject_revoked_since(parent.account_id, parent.created_at)
  THEN
    outcome := 'account_inactive';
    RETURN NEXT;
    RETURN;
  END IF;
  IF parent.org_id IS NOT NULL THEN
    SELECT membership.status INTO membership_state FROM uts.org_memberships AS membership
    WHERE membership.org_id = parent.org_id AND membership.account_id = parent.account_id
    FOR SHARE;
    IF membership_state IS DISTINCT FROM 'active' THEN
      outcome := 'membership_denied';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  lifetime_seconds := least(
    p_max_lifetime_seconds,
    floor(extract(epoch FROM parent.expires_at - clock_timestamp()))
  )::integer;
  IF lifetime_seconds < 1 THEN
    outcome := 'parent_ended';
    RETURN NEXT;
    RETURN;
  END IF;
  outcome := 'issued';
  token_id := gen_random_uuid();
  account_id := parent.account_id;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.maintain_session_ingest_runtime_parents()
RETURNS TABLE (kind text, deleted integer)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH removed AS (
    DELETE FROM uts.session_ingest_runtime_parents WHERE id IN (
      SELECT id FROM uts.session_ingest_runtime_parents WHERE expires_at <= now()
      ORDER BY expires_at LIMIT 5000 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  )
  SELECT 'session_ingest_runtime_parents'::text, count(*)::integer FROM removed
$$;

REVOKE ALL ON FUNCTION
  uts.register_session_ingest_runtime_parent(text, uuid, text, text, uuid, text, timestamptz),
  uts.end_session_ingest_runtime_parent(uuid),
  uts.mint_session_ingest_runtime_token(text, text, uuid, text, uuid, integer),
  uts.maintain_session_ingest_runtime_parents()
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.mint_session_ingest_runtime_token(text, text, uuid, text, uuid, integer),
  uts.maintain_session_ingest_runtime_parents()
TO uts_app;
