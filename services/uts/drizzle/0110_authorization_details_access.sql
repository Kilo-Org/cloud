-- Validate the NOT VALID RFC 9396 `authorization_details` checks added by 0109 under SHARE UPDATE
-- EXCLUSIVE and grant INSERT (authorization_details) on both tables to uts_app.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.authorization_codes VALIDATE CONSTRAINT authorization_codes_authorization_details_check;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families VALIDATE CONSTRAINT third_party_grant_families_authorization_details_check;
--> statement-breakpoint
GRANT INSERT (authorization_details) ON uts.authorization_codes TO uts_app;
--> statement-breakpoint
GRANT INSERT (authorization_details) ON uts.third_party_grant_families TO uts_app;
