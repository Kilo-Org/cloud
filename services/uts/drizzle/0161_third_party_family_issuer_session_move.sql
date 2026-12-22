SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
-- Retry the lock as a unit so waiting on one table never blocks any of the others.
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.sign_in_pending_signups, uts.device_codes, uts.authorization_codes,
        uts.browser_sessions, uts.device_sessions IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
-- `proven_auth_time`: when the user last proved who they are for this session. Null for a provider
-- sign-in that could have been silent, and for every row older than this column. A pending sign-up
-- hands it to the browser session it opens; a device code and an authorization code hand the
-- approving session's to the device session.
ALTER TABLE uts.sign_in_pending_signups ADD COLUMN proven_auth_time timestamptz;
--> statement-breakpoint
ALTER TABLE uts.device_codes ADD COLUMN proven_auth_time timestamptz;
--> statement-breakpoint
ALTER TABLE uts.authorization_codes ADD COLUMN proven_auth_time timestamptz;
--> statement-breakpoint
-- `replaced_by_session_id`: the session that took over this one's OIDC families. It holds no
-- foreign key, like `selected_sso_browser_session_id`: retention deletes the rows independently.
ALTER TABLE uts.browser_sessions
  ADD COLUMN proven_auth_time timestamptz,
  ADD COLUMN replaced_by_session_id uuid;
--> statement-breakpoint
ALTER TABLE uts.device_sessions ADD COLUMN proven_auth_time timestamptz;
--> statement-breakpoint
GRANT INSERT (proven_auth_time) ON uts.sign_in_pending_signups, uts.authorization_codes,
  uts.browser_sessions, uts.device_sessions TO uts_app;
--> statement-breakpoint
GRANT UPDATE (proven_auth_time) ON uts.device_codes TO uts_app;
--> statement-breakpoint
GRANT UPDATE (replaced_by_session_id) ON uts.browser_sessions TO uts_app;
--> statement-breakpoint
-- A repeated sign-in can move its OIDC families to the new issuer session.
GRANT UPDATE (issuer_browser_session_id) ON uts.third_party_grant_families TO uts_app;
