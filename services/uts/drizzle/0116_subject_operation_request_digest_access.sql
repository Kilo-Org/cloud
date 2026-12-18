-- Validate the NOT VALID 32-byte digest check added by 0115 under SHARE UPDATE EXCLUSIVE and
-- grant SELECT/INSERT on request_digest to uts_app.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.subject_operations VALIDATE CONSTRAINT subject_operations_request_digest_check;
--> statement-breakpoint
GRANT SELECT (request_digest), INSERT (request_digest) ON uts.subject_operations TO uts_app;
