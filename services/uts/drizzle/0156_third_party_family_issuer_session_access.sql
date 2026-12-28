SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families
  VALIDATE CONSTRAINT third_party_grant_families_issuer_browser_session_id_fkey;
--> statement-breakpoint
GRANT INSERT (issuer_browser_session_id) ON uts.third_party_grant_families TO uts_app;
