SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Match `tierBChecks` in `src/signin/gates-store.ts`: `recent_sign_in` requires a fresh
-- `proven_auth_time`, never raw `auth_time`. Silent provider/SSO sessions leave
-- `proven_auth_time` NULL while `auth_time` is within 10 minutes; reading `auth_time` here
-- caused `require_fresh_credential_gate()` to reject `gate_passes.satisfied_by = '{passkey}'`
-- with SQLSTATE 23514 for the first 10 minutes after sign-in.
CREATE OR REPLACE FUNCTION uts.tier_b_checks(
  p_account_id text,
  p_browser_session_id uuid,
  p_device_session_id uuid
) RETURNS uts.gate_check[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN session.proven_auth_time > now() - interval '10 minutes'
          AND session.proven_auth_time <= now()
      THEN 'recent_sign_in'::uts.gate_check END,
    CASE WHEN EXISTS (
      SELECT 1 FROM uts.step_ups AS step_up
      WHERE step_up.account_id = p_account_id
        AND step_up.completed_at > now() - interval '10 minutes'
        AND step_up.purpose = 'gate'::uts.step_up_purpose
        AND step_up.browser_session_id IS NOT DISTINCT FROM p_browser_session_id
        AND step_up.device_session_id IS NOT DISTINCT FROM p_device_session_id
        AND step_up.expires_at > now()
    ) THEN 'passkey'::uts.gate_check END
  ], NULL)
  FROM (
    SELECT CASE WHEN browser.token_hash IS NOT NULL THEN browser.proven_auth_time END AS proven_auth_time
    FROM uts.browser_sessions AS browser
    WHERE browser.id = p_browser_session_id
      AND browser.account_id = p_account_id
      AND browser.status = 'active'::uts.session_status
      AND browser.idle_expires_at > now()
      AND browser.expires_at > now()
    UNION ALL
    SELECT device.proven_auth_time
    FROM uts.device_sessions AS device
    WHERE device.id = p_device_session_id
      AND device.account_id = p_account_id
      AND device.status = 'active'::uts.session_status
  ) AS session
  WHERE num_nonnulls(p_browser_session_id, p_device_session_id) = 1;
$$;
