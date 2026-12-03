-- Sandbox grant issue and broker mint (design section 5.10; contract C5). The sandbox broker holds
-- one grant per session and mints one short-lived token per destination scope; the row is written
-- by the Cloud Agent launch step and ended with the session or the account. The routes that call
-- these statements live in `src/sandbox/`.
--
-- The two ids the launch already knows join the grant's binding, so a later read can match the
-- grant with the runtime authorization and allocation it was created for. The table has never had
-- an issuance path, so no row predates these columns.

SET LOCAL ROLE uts_owner;

ALTER TABLE uts.sandbox_grants
  ADD COLUMN authorization_id text NOT NULL
    CHECK (length(authorization_id) BETWEEN 1 AND 256),
  ADD COLUMN allocation_id text NOT NULL
    CHECK (length(allocation_id) BETWEEN 1 AND 256);

CREATE INDEX sandbox_grants_account_org_idx ON uts.sandbox_grants (account_id, org_id);

-- A subject cutoff is taken under the subject lock, after every earlier mint of the subject
-- committed, so it is later than each token those mints signed. The feed still finds the entry by
-- its transaction-time `revoked_at`, so the cutoff may now follow it by the lock wait.
ALTER TABLE uts.revocations DROP CONSTRAINT revocations_kind_shape;
ALTER TABLE uts.revocations ADD CONSTRAINT revocations_kind_shape CHECK (
  CASE kind
    WHEN 'subject' THEN revoked_before IS NOT NULL
      AND revoked_before < feed_expires_at
      AND feed_expires_at >= revoked_at + interval '10 minutes'
    WHEN 'pat' THEN revoked_before IS NULL
      AND feed_expires_at = revoked_at + interval '15 minutes'
    ELSE revoked_before IS NULL AND feed_expires_at >= revoked_at + interval '10 minutes'
  END
);

CREATE OR REPLACE FUNCTION uts.revoke_everything_of(
  p_subject text,
  p_reason uts.revoke_reason,
  p_keep interval
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cutoff timestamptz;
  browser integer;
  device integer;
  families integer := 0;
  pats integer;
  policies integer;
  sandboxes integer;
  denied_device_codes integer;
  codes integer;
  consents integer;
  item record;
BEGIN
  PERFORM uts.lock_subject(p_subject);
  cutoff := clock_timestamp();
  INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
  VALUES ('subject', p_subject, cutoff, now() + p_keep)
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO UPDATE
  SET revoked_before = greatest(uts.revocations.revoked_before, EXCLUDED.revoked_before),
    feed_expires_at = greatest(uts.revocations.feed_expires_at, EXCLUDED.feed_expires_at);
  UPDATE uts.accounts AS account SET revoked_before = cutoff, updated_at = now()
  WHERE account.id = p_subject;
  browser := uts.end_browser_sessions_of(p_subject, p_reason);
  device := uts.end_device_grants_of(p_subject, p_reason);
  FOR item IN
    SELECT family.id FROM uts.third_party_grant_families AS family
    WHERE family.account_id = p_subject AND family.status = 'active'
  LOOP
    IF uts.end_grant('third_party', item.id, p_reason) IS NOT NULL THEN
      families := families + 1;
    END IF;
  END LOOP;
  pats := uts.revoke_pats_of(p_subject, p_reason);
  UPDATE uts.ci_trust_policies AS policy
  SET status = 'revoked', revoked_at = now(), updated_at = now()
  WHERE policy.account_id = p_subject AND policy.status = 'active';
  GET DIAGNOSTICS policies = ROW_COUNT;
  UPDATE uts.sandbox_grants AS sandbox SET status = 'ended', ended_at = now()
  WHERE sandbox.account_id = p_subject AND sandbox.status = 'active';
  GET DIAGNOSTICS sandboxes = ROW_COUNT;
  -- The device polls `access_denied` (RFC 8628 section 3.5) and starts again.
  UPDATE uts.device_codes AS code
  SET status = 'denied', denied_at = now(), approved_at = NULL, gate_pass_id = NULL,
    auth_time = NULL, amr = NULL
  WHERE code.account_id = p_subject AND code.status = 'approved';
  GET DIAGNOSTICS denied_device_codes = ROW_COUNT;
  -- An exchange then finds no code (`invalid_grant`); a consumed code stays for reuse detection.
  DELETE FROM uts.authorization_codes AS code
  WHERE code.account_id = p_subject AND code.status = 'issued';
  GET DIAGNOSTICS codes = ROW_COUNT;
  UPDATE uts.third_party_consents AS consent SET status = 'revoked', revoked_at = now()
  WHERE consent.account_id = p_subject AND consent.status = 'active';
  GET DIAGNOSTICS consents = ROW_COUNT;
  RETURN jsonb_build_object(
    'browserSessions', browser,
    'deviceGrants', device,
    'thirdPartyFamilies', families,
    'pats', pats,
    'ciTrustPolicies', policies,
    'sandboxGrants', sandboxes,
    'deviceCodes', denied_device_codes,
    'authorizationCodes', codes,
    'consents', consents
  );
END
$$;

-- A sandbox session key the Cloud Agent retired, with the binding it reserved the key for. The
-- Cloud Agent reserves a fresh key (`<session>:<generation>`) for every allocation and retires it
-- when the allocation ends, whether or not its issue ever committed; an issue for a retired key is
-- refused, so a delayed first issue can never create a grant after the stop.
CREATE TABLE uts.retired_sandbox_sessions (
  sandbox_session_id text PRIMARY KEY CHECK (length(sandbox_session_id) BETWEEN 1 AND 256),
  authorization_id text NOT NULL CHECK (length(authorization_id) BETWEEN 1 AND 256),
  allocation_id text NOT NULL CHECK (length(allocation_id) BETWEEN 1 AND 256),
  retired_at timestamptz NOT NULL DEFAULT now()
);

-- Issue and end of one session key run one at a time, whichever account the key belongs to.
CREATE FUNCTION uts.lock_sandbox_session(p_session_id text) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('uts.sandbox_session:' || $1, 0))
$$;

CREATE FUNCTION uts.end_removed_member_sandbox_grants() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE uts.sandbox_grants AS sandbox
  SET status = 'ended', ended_at = statement_timestamp()
  WHERE sandbox.account_id = NEW.account_id AND sandbox.org_id = NEW.org_id
    AND sandbox.status = 'active';
  RETURN NEW;
END
$$;

CREATE TRIGGER sandbox_grants_end_on_member_removal
  AFTER UPDATE OF status ON uts.org_memberships
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'removed')
  EXECUTE FUNCTION uts.end_removed_member_sandbox_grants();

-- Only destinations explicitly approved for a sandbox. Account management and export scopes
-- are deliberately absent; organization scopes also require their normal live role.
CREATE FUNCTION uts.sandbox_scope_allowed(p_scope text, p_role uts.org_role) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE p_scope
    WHEN 'kilo-api:profile.read' THEN true
    WHEN 'kilo-gateway:inference' THEN true
    WHEN 'ai-attribution:identity.read' THEN
      coalesce(p_role = ANY(uts.scope_org_roles(p_scope)), false)
    ELSE false
  END
$$;

-- Every actual active-to-ended transition records its id for feed publication. The entry lives
-- until ten minutes past the grant's expiry, beyond the last token it could mint.
CREATE FUNCTION uts.feed_ended_sandbox_grant() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES (
    'sandbox_grant',
    NEW.id::text,
    greatest(NEW.expires_at, now()) + interval '10 minutes'
  )
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  RETURN NEW;
END
$$;

CREATE TRIGGER sandbox_grants_feed_end
  AFTER UPDATE OF status ON uts.sandbox_grants
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'ended')
  EXECUTE FUNCTION uts.feed_ended_sandbox_grant();

-- POST /internal/sandbox-grants: one grant per sandbox session. Outcomes:
--
-- * `issued`: a new active grant bound to the account, session, authorization, allocation,
--   scopes and organization, expiring `p_ttl_seconds` from now (whole seconds).
-- * `existing`: the session already holds a live grant with exactly this binding, so a repeated
--   launch step answers the same grant id and expiry and writes nothing.
-- * `account_inactive`: the account is missing or blocked.
-- * `subject_reset`: the account's tokens were reset at or after `p_requested_at`, the instant
--   the Worker received the request (less its 10-second clock-skew bound), before it verified
--   the caller or read the body.
-- * `membership_denied`: the body names an organization the account is not an active member of.
-- * `scope_denied`: a scope is outside the sandbox destination allowlist or the member's role.
-- * `session_conflict`: the session already holds a grant with another binding, or an ended or
--   expired one, or the key was retired; a relaunch never rewrites the authority an earlier
--   launch recorded.
--
-- `expires_at` is the persisted expiry of the issued or existing grant, in epoch seconds.
CREATE FUNCTION uts.issue_sandbox_grant(
  p_account_id text,
  p_org_id uuid,
  p_session_id text,
  p_authorization_id text,
  p_allocation_id text,
  p_scopes text[],
  p_ttl_seconds integer,
  p_requested_at timestamptz
) RETURNS TABLE (outcome text, grant_id uuid, expires_at integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account_state uts.account_status;
  membership_state uts.membership_status;
  member_role uts.org_role;
  new_id uuid;
  new_expiry timestamptz;
  held uts.sandbox_grants%ROWTYPE;
  cutoff timestamptz;
BEGIN
  PERFORM uts.require_inputs(
    'uts.issue_sandbox_grant',
    num_nulls(p_account_id, p_session_id, p_authorization_id, p_allocation_id, p_scopes,
      p_ttl_seconds, p_requested_at) = 0
  );
  IF p_ttl_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'a sandbox grant lives 60 to 86400 seconds' USING ERRCODE = '22023';
  END IF;
  IF NOT uts.is_scope_set(p_scopes) THEN
    RAISE EXCEPTION 'the scopes are not a canonical scope set' USING ERRCODE = '22023';
  END IF;
  IF length(p_session_id) NOT BETWEEN 1 AND 256
    OR length(p_authorization_id) NOT BETWEEN 1 AND 256
    OR length(p_allocation_id) NOT BETWEEN 1 AND 256
  THEN
    RAISE EXCEPTION 'the session, authorization and allocation ids are 1 to 256 characters'
      USING ERRCODE = '22023';
  END IF;
  IF p_session_id !~ '^.+:(0|[1-9][0-9]*)$' THEN
    RAISE EXCEPTION 'a sandbox session key is <session>:<generation>' USING ERRCODE = '22023';
  END IF;

  PERFORM uts.lock_sandbox_session(p_session_id);
  IF EXISTS (
    SELECT FROM uts.retired_sandbox_sessions AS retired
    WHERE retired.sandbox_session_id = p_session_id
  ) THEN
    outcome := 'session_conflict';
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM uts.lock_subject(p_account_id);
  SELECT account.status, account.revoked_before INTO account_state, cutoff
  FROM uts.accounts AS account
  WHERE account.id = p_account_id;
  IF p_org_id IS NOT NULL THEN
    SELECT membership.status, membership.role INTO membership_state, member_role
    FROM uts.org_memberships AS membership
    WHERE membership.org_id = p_org_id AND membership.account_id = p_account_id
    FOR SHARE;
  END IF;

  IF account_state IS DISTINCT FROM 'active' THEN
    outcome := 'account_inactive';
    RETURN NEXT;
    RETURN;
  END IF;
  -- A reset after the request arrived refuses the launch it carries. A request time later than
  -- this transaction's start (a Worker clock ahead of the store) counts from the start instead.
  IF cutoff >= least(p_requested_at, now()) THEN
    outcome := 'subject_reset';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_org_id IS NOT NULL AND membership_state IS DISTINCT FROM 'active' THEN
    outcome := 'membership_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM unnest(p_scopes) AS scope WHERE NOT uts.sandbox_scope_allowed(scope, member_role)) THEN
    outcome := 'scope_denied';
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO uts.sandbox_grants AS sandbox (
    account_id, sandbox_session_id, authorization_id, allocation_id, allowed_scopes, org_id,
    expires_at
  )
  VALUES (
    p_account_id, p_session_id, p_authorization_id, p_allocation_id, p_scopes, p_org_id,
    date_trunc('second', statement_timestamp()) + make_interval(secs => p_ttl_seconds)
  )
  ON CONFLICT (sandbox_session_id) DO NOTHING
  RETURNING sandbox.id, sandbox.expires_at INTO new_id, new_expiry;

  IF new_id IS NOT NULL THEN
    grant_id := new_id;
    expires_at := floor(extract(epoch FROM new_expiry))::integer;
    outcome := 'issued';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO held FROM uts.sandbox_grants AS sandbox
  WHERE sandbox.sandbox_session_id = p_session_id;

  IF held.status = 'active'
    AND held.expires_at > clock_timestamp()
    AND held.account_id = p_account_id
    AND held.authorization_id = p_authorization_id
    AND held.allocation_id = p_allocation_id
    AND held.org_id IS NOT DISTINCT FROM p_org_id
    AND held.allowed_scopes = p_scopes
  THEN
    grant_id := held.id;
    expires_at := floor(extract(epoch FROM held.expires_at))::integer;
    outcome := 'existing';
  ELSE
    outcome := 'session_conflict';
  END IF;
  RETURN NEXT;
END
$$;

-- POST /internal/sandbox-tokens: decide the canonical id and absolute token times together.
CREATE FUNCTION uts.mint_sandbox_token(p_grant_id uuid, p_scope text)
RETURNS TABLE (outcome text, token_id uuid, account_id text, org_id uuid, grant_id uuid,
  issued_at integer, expires_at integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held uts.sandbox_grants%ROWTYPE;
  account_state uts.account_status;
  member_role uts.org_role;
  subject_id text;
  cutoff timestamptz;
  issued_second integer;
  expiry_second integer;
BEGIN
  PERFORM uts.require_inputs(
    'uts.mint_sandbox_token',
    num_nulls(p_grant_id, p_scope) = 0
  );
  IF NOT uts.is_scope(p_scope) THEN
    RAISE EXCEPTION 'the scope is malformed' USING ERRCODE = '22023';
  END IF;
  SELECT sandbox.account_id INTO subject_id FROM uts.sandbox_grants AS sandbox
  WHERE sandbox.id = p_grant_id;
  IF NOT FOUND THEN
    outcome := 'unknown_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM uts.lock_subject(subject_id);

  -- The share lock makes an explicit end wait for this decision, or this read see it ended.
  SELECT * INTO held FROM uts.sandbox_grants AS sandbox WHERE sandbox.id = p_grant_id FOR SHARE;
  IF NOT FOUND THEN
    outcome := 'unknown_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  IF held.status <> 'active' OR held.expires_at <= clock_timestamp() THEN
    outcome := 'grant_ended';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT (p_scope = ANY(held.allowed_scopes)) THEN
    outcome := 'scope_not_granted';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT account.status, account.revoked_before INTO account_state, cutoff
  FROM uts.accounts AS account
  WHERE account.id = held.account_id;
  IF account_state IS DISTINCT FROM 'active' THEN
    outcome := 'account_inactive';
    RETURN NEXT;
    RETURN;
  END IF;
  IF held.org_id IS NOT NULL THEN
    SELECT membership.role INTO member_role FROM uts.org_memberships AS membership
    WHERE membership.org_id = held.org_id AND membership.account_id = held.account_id
      AND membership.status = 'active';
    IF NOT FOUND THEN
      outcome := 'membership_denied';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  IF NOT uts.sandbox_scope_allowed(p_scope, member_role) THEN
    outcome := 'scope_not_granted';
    RETURN NEXT;
    RETURN;
  END IF;

  issued_second := floor(extract(epoch FROM clock_timestamp()))::integer;
  IF to_timestamp(issued_second) <= cutoff THEN
    outcome := 'reset_pending';
    RETURN NEXT;
    RETURN;
  END IF;
  expiry_second := least(issued_second + 300, floor(extract(epoch FROM held.expires_at))::integer);
  IF expiry_second <= issued_second THEN
    outcome := 'grant_ended';
    RETURN NEXT;
    RETURN;
  END IF;

  token_id := gen_random_uuid();
  account_id := held.account_id;
  org_id := held.org_id;
  grant_id := held.id;
  issued_at := issued_second;
  expires_at := expiry_second;
  outcome := 'issued';
  RETURN NEXT;
END
$$;

-- DELETE /internal/sandbox-grants: retire one reserved session key. The key and its binding are
-- recorded as retired whether or not a grant was ever issued for them, and a live grant with the
-- key ends. A key whose grant or retirement holds another binding is refused (NULL). A repeat
-- writes nothing and answers the grant's live feed entry again, so a failed publication can be
-- retried; a key that never had a grant answers no entries. The grant row lock also makes a
-- concurrent mint, which reads the row with a share lock, wait for the end or see it ended.
CREATE FUNCTION uts.end_sandbox_grant(
  p_environment text, p_session_id text, p_authorization_id text, p_allocation_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held uts.sandbox_grants%ROWTYPE;
  ended uts.sandbox_grants%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs(
    'uts.end_sandbox_grant',
    num_nulls(p_environment, p_session_id, p_authorization_id, p_allocation_id) = 0
  );
  PERFORM uts.lock_sandbox_session(p_session_id);
  IF EXISTS (
    SELECT FROM uts.retired_sandbox_sessions AS retired
    WHERE retired.sandbox_session_id = p_session_id
      AND (retired.authorization_id <> p_authorization_id
        OR retired.allocation_id <> p_allocation_id)
  ) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO held FROM uts.sandbox_grants AS sandbox
  WHERE sandbox.sandbox_session_id = p_session_id
  FOR UPDATE;
  IF FOUND AND (held.authorization_id <> p_authorization_id
    OR held.allocation_id <> p_allocation_id)
  THEN
    RETURN NULL;
  END IF;
  INSERT INTO uts.retired_sandbox_sessions (sandbox_session_id, authorization_id, allocation_id)
  VALUES (p_session_id, p_authorization_id, p_allocation_id)
  ON CONFLICT (sandbox_session_id) DO NOTHING;
  IF held.id IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;
  UPDATE uts.sandbox_grants AS sandbox SET status = 'ended', ended_at = statement_timestamp()
  WHERE sandbox.id = held.id AND sandbox.status = 'active'
  RETURNING * INTO ended;
  IF FOUND THEN
    PERFORM uts.write_system_audit_event(
      p_environment, 'ai.kilo.uts.grant.revoked', 3002, 2, ended.account_id,
      jsonb_build_object('grantId', ended.id, 'reason', 'sandbox_ended', 'org', ended.org_id)
    );
  END IF;
  RETURN uts.live_feed_entries('sandbox_grant', held.id::text);
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.issue_sandbox_grant(text, uuid, text, text, text, text[], integer, timestamptz),
  uts.mint_sandbox_token(uuid, text),
  uts.end_sandbox_grant(text, text, text, text)
TO uts_app;
