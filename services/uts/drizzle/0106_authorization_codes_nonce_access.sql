-- Validate the NOT VALID nonce check added by 0105 under SHARE UPDATE EXCLUSIVE and grant
-- INSERT (nonce) on uts.authorization_codes to uts_app.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.authorization_codes VALIDATE CONSTRAINT authorization_codes_nonce_check;
--> statement-breakpoint
GRANT INSERT (nonce) ON uts.authorization_codes TO uts_app;
