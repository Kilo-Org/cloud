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

-- An ended grant puts its id on the revocation feed, so every token minted from it stops even
-- while a verifier still holds an older feed copy. The entry lives until 10 minutes after the
-- grant's own expiry, past the longest token the broker can have minted.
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
--   scopes and organization, expiring `p_ttl_seconds` from now.
-- * `existing`: the session already holds a live grant with exactly this binding, so a repeated
--   launch step answers the same grant id and writes nothing.
-- * `account_inactive`: the account is missing or blocked.
-- * `membership_denied`: the body names an organization the account is not an active member of.
-- * `session_conflict`: the session already holds a grant with another binding, or an ended one;
--   a relaunch never rewrites the authority an earlier launch recorded.
CREATE FUNCTION uts.issue_sandbox_grant(
  p_account_id text,
  p_org_id uuid,
  p_session_id text,
  p_authorization_id text,
  p_allocation_id text,
  p_scopes text[],
  p_ttl_seconds integer
) RETURNS TABLE (outcome text, grant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account_state uts.account_status;
  membership_state uts.membership_status;
  new_id uuid;
  held uts.sandbox_grants%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs(
    'uts.issue_sandbox_grant',
    num_nulls(p_account_id, p_session_id, p_authorization_id, p_allocation_id, p_scopes,
      p_ttl_seconds) = 0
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

  SELECT account.status, membership.status
  INTO account_state, membership_state
  FROM uts.accounts AS account
  LEFT JOIN uts.org_memberships AS membership
    ON membership.org_id = p_org_id AND membership.account_id = account.id
  WHERE account.id = p_account_id;

  IF account_state IS DISTINCT FROM 'active' THEN
    outcome := 'account_inactive';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_org_id IS NOT NULL AND membership_state IS DISTINCT FROM 'active' THEN
    outcome := 'membership_denied';
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO uts.sandbox_grants (
    account_id, sandbox_session_id, authorization_id, allocation_id, allowed_scopes, org_id,
    expires_at
  )
  VALUES (
    p_account_id, p_session_id, p_authorization_id, p_allocation_id, p_scopes, p_org_id,
    statement_timestamp() + make_interval(secs => p_ttl_seconds)
  )
  ON CONFLICT (sandbox_session_id) DO NOTHING
  RETURNING id INTO new_id;

  IF new_id IS NOT NULL THEN
    grant_id := new_id;
    outcome := 'issued';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO held FROM uts.sandbox_grants AS sandbox
  WHERE sandbox.sandbox_session_id = p_session_id;

  IF held.status = 'active'
    AND held.account_id = p_account_id
    AND held.authorization_id = p_authorization_id
    AND held.allocation_id = p_allocation_id
    AND held.org_id IS NOT DISTINCT FROM p_org_id
    AND held.allowed_scopes = p_scopes
  THEN
    grant_id := held.id;
    outcome := 'existing';
  ELSE
    outcome := 'session_conflict';
  END IF;
  RETURN NEXT;
END
$$;

-- POST /internal/sandbox-tokens: one short-lived token for one scope of a live grant. Outcomes:
--
-- * `issued`: the grant is active and unexpired, its account is active, the scope is one the
--   grant allows, and the token's lifetime is the grant's remaining time capped at 300 seconds.
-- * `unknown_grant`, `grant_ended`, `scope_not_granted`, `account_inactive`: the four refusals.
--
-- The statement writes no row and takes no lock: the token is signed by the Worker's signer into
-- an object its `jti` picks, and the grant's revocation entry ends it.
CREATE FUNCTION uts.mint_sandbox_token(p_grant_id uuid, p_scope text)
RETURNS TABLE (outcome text, token_id uuid, account_id text, org_id uuid, lifetime_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held uts.sandbox_grants%ROWTYPE;
  account_state uts.account_status;
  remaining integer;
BEGIN
  PERFORM uts.require_inputs(
    'uts.mint_sandbox_token',
    num_nulls(p_grant_id, p_scope) = 0
  );
  IF NOT uts.is_scope(p_scope) THEN
    RAISE EXCEPTION 'the scope is malformed' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO held FROM uts.sandbox_grants AS sandbox WHERE sandbox.id = p_grant_id;
  IF NOT FOUND THEN
    outcome := 'unknown_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  IF held.status <> 'active' OR held.expires_at <= statement_timestamp() THEN
    outcome := 'grant_ended';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT (p_scope = ANY(held.allowed_scopes)) THEN
    outcome := 'scope_not_granted';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT account.status INTO account_state
  FROM uts.accounts AS account
  WHERE account.id = held.account_id;
  IF account_state IS DISTINCT FROM 'active' THEN
    outcome := 'account_inactive';
    RETURN NEXT;
    RETURN;
  END IF;

  remaining := floor(extract(epoch FROM (held.expires_at - statement_timestamp())))::integer;
  IF remaining < 1 THEN
    outcome := 'grant_ended';
    RETURN NEXT;
    RETURN;
  END IF;

  token_id := gen_random_uuid();
  account_id := held.account_id;
  org_id := held.org_id;
  lifetime_seconds := least(300, remaining);
  outcome := 'issued';
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION uts.feed_ended_sandbox_grant() TO uts_app;
GRANT EXECUTE ON FUNCTION
  uts.issue_sandbox_grant(text, uuid, text, text, text, text[], integer),
  uts.mint_sandbox_token(uuid, text)
TO uts_app;
