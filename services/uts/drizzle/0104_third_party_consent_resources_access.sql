SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Validate the NOT VALID check added by 0101 under SHARE UPDATE EXCLUSIVE so live consent reads
-- and writes keep running during the scan. No stronger lock is acquired in this migration.
ALTER TABLE uts.third_party_consents VALIDATE CONSTRAINT third_party_consents_resources_valid;
--> statement-breakpoint

GRANT INSERT (resources) ON uts.third_party_consents TO uts_app;
