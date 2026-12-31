SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" VALIDATE CONSTRAINT "authorization_codes_mobile_browser_verified_shape";--> statement-breakpoint
GRANT INSERT (mobile_browser_verified) ON TABLE uts.authorization_codes TO uts_app;
