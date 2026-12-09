ALTER TABLE "uts"."email_codes" ADD COLUMN "turnstile_passed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
GRANT INSERT (purpose, email_hash, email, link_hash, code_hash, binder_hash, return_to,
  expires_at, turnstile_passed) ON uts.email_codes TO uts_app;
