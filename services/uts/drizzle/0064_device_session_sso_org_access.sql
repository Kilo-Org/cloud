SET LOCAL ROLE uts_owner;
--> statement-breakpoint
GRANT INSERT (account_id, client_class, device_label, platform, auth_time, amr, client_ip, asn,
  country, city, sso_organization_id) ON uts.device_sessions TO uts_app;
