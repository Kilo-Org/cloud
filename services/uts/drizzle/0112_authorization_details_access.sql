-- Validate the NOT VALID RFC 9396 `authorization_details` checks added by 0111 under SHARE UPDATE
-- EXCLUSIVE and grant uts_app INSERT on the columns 0111 added.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.authorization_codes VALIDATE CONSTRAINT authorization_codes_authorization_details_check;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families VALIDATE CONSTRAINT third_party_grant_families_authorization_details_check;
--> statement-breakpoint
GRANT INSERT (authorization_details) ON uts.authorization_codes TO uts_app;
--> statement-breakpoint
GRANT INSERT (authorization_details) ON uts.third_party_grant_families TO uts_app;
--> statement-breakpoint
GRANT INSERT (requires_review) ON uts.third_party_consents TO uts_app;
