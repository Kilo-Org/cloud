SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE uts.email_codes
  VALIDATE CONSTRAINT email_codes_account_shape,
  VALIDATE CONSTRAINT email_codes_purpose_shape,
  VALIDATE CONSTRAINT email_codes_mailbox_recovery_shape;