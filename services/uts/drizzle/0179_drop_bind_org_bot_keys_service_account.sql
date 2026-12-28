SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Drop the unused SECURITY DEFINER backfill routine; the organization bot key
-- binding flow no longer uses it and it is not needed by runtime callers.
DROP FUNCTION IF EXISTS uts.bind_org_bot_keys_service_account(uuid, text);
