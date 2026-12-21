SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families ADD COLUMN issuer_browser_session_id uuid;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families
  ADD CONSTRAINT third_party_grant_families_issuer_browser_session_id_fkey
  FOREIGN KEY (issuer_browser_session_id)
  REFERENCES uts.browser_sessions (id)
  ON DELETE SET NULL
  NOT VALID;
--> statement-breakpoint
CREATE INDEX third_party_grant_families_issuer_browser_session_idx
  ON uts.third_party_grant_families USING btree (issuer_browser_session_id)
  WHERE (issuer_browser_session_id IS NOT NULL);
