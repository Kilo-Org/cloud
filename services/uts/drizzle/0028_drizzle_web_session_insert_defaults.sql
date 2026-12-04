SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The Drizzle insert names every column, including the defaulted ones. The app already inserts
-- and updates the credential-bearing columns; these are the defaults it now names explicitly.
GRANT INSERT (id, created_at, last_seen_at, status, revoked_at, revoke_reason, denied_audited_at,
  cleanup_kept_at, device_key_hash, selected_sso_activation) ON uts.browser_sessions TO uts_app;
