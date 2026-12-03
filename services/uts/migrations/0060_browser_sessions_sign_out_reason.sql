SET LOCAL ROLE uts_owner;

-- A user's own "sign out everywhere" from a Web browser that holds no UTS session handle ends the
-- account's browser sessions through `end_browser_sessions` with the reason `sign_out`, the same
-- reason the handle's own end-all records. Every other operation keeps its reasons.
CREATE OR REPLACE FUNCTION uts.subject_reason_allowed(p_operation uts.subject_operation, p_reason text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
RETURN CASE p_operation
  WHEN 'revoke' THEN p_reason IN ('access_block', 'account_recovery', 'account_reset', 'account_deleted')
  WHEN 'unblock' THEN p_reason = 'access_unblock'
  WHEN 'end_browser_sessions'
    THEN p_reason IN ('staff_signout', 'workos_relink', 'scim_mailbox_move', 'apple_consent_revoked',
      'sign_out')
  WHEN 'end_device_sessions' THEN p_reason = 'apple_consent_revoked'
  WHEN 'revoke_api_credentials' THEN p_reason = 'staff_api_reset'
  ELSE p_reason IS NULL
END;
