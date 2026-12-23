SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Minimal column-level grants so `uts_import` can enqueue OIDC Back-Channel Logout outbox rows
-- during conservative-mode third-party grant family revocations.
GRANT SELECT (client_id, service_account_id, scopes)
  ON uts.third_party_grant_families TO uts_import;
--> statement-breakpoint
GRANT SELECT (client_id, status, document)
  ON uts.third_party_clients TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, client_id, sid),
  INSERT (client_id, subject_id, sid, logout_uri)
  ON uts.backchannel_logout_outbox TO uts_import;
