SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- 0005 revoked the tables' UPDATE privilege from the app, which dropped the earlier column
-- grants with it; only the columns re-granted since survived. 0038 re-granted `last_used_at` on
-- PATs and exempted the display-only update of it on both credential tables; the org bot key
-- lookup's background touch needs the same column grant.
GRANT UPDATE (last_used_at) ON uts.org_bot_keys TO uts_app;
