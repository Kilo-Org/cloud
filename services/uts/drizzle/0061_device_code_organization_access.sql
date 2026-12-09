SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- A first-party device code names the organization its grant acts in (`org`). Its approval
-- records the SSO proof the redemption and every refresh re-check.
GRANT INSERT (org_id) ON uts.device_codes TO uts_app;
--> statement-breakpoint
GRANT UPDATE (selected_sso_connection, selected_sso_organization, selected_sso_activation) ON uts.device_codes TO uts_app;
--> statement-breakpoint
