SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
-- A repeated sign-in of the same account moves its OIDC families to the session that replaces the
-- browser's old one (src/bff/session-end.ts, `replaceIssuerBrowserSession`).
GRANT UPDATE (issuer_browser_session_id) ON uts.third_party_grant_families TO uts_app;
