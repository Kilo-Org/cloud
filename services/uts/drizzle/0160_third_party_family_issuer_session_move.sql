SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
-- A repeated sign-in of the same account moves its OIDC families to the session that replaces the
-- browser's old one (src/bff/session-end.ts, `replaceIssuerBrowserSession`).
GRANT UPDATE (issuer_browser_session_id) ON uts.third_party_grant_families TO uts_app;
--> statement-breakpoint
-- `proven_auth_time`: when the user last proved who they are for this session. Null for a provider
-- sign-in that could have been silent, and for every session older than this column.
-- `replaced_by_session_id`: the session that took over this one's OIDC families. It holds no
-- foreign key, like `selected_sso_browser_session_id`: retention deletes the rows independently.
ALTER TABLE uts.browser_sessions
  ADD COLUMN proven_auth_time timestamptz,
  ADD COLUMN replaced_by_session_id uuid;
--> statement-breakpoint
GRANT INSERT (proven_auth_time), UPDATE (replaced_by_session_id) ON uts.browser_sessions TO uts_app;
