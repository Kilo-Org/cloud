-- Validate the NOT VALID checks added by 0150 under SHARE UPDATE EXCLUSIVE and grant uts_app
-- INSERT on `resources` and `authorization_details`.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.device_codes VALIDATE CONSTRAINT device_codes_resources_valid;
--> statement-breakpoint
ALTER TABLE uts.device_codes VALIDATE CONSTRAINT device_codes_authorization_details_check;
--> statement-breakpoint
GRANT INSERT (resources, authorization_details) ON uts.device_codes TO uts_app;
