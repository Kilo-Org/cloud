SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE uts.authorization_codes VALIDATE CONSTRAINT authorization_codes_selected_sso_shape;
--> statement-breakpoint
ALTER TABLE uts.device_codes VALIDATE CONSTRAINT device_codes_selected_sso_shape;
--> statement-breakpoint
ALTER TABLE uts.refresh_grants VALIDATE CONSTRAINT refresh_grants_selected_sso_shape;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families VALIDATE CONSTRAINT third_party_selected_sso_shape;
