-- Web is the sole source of truth for organization authorization: UTS holds no organization mirror
-- and no 2PC organization hold, so the intent rows and the organization stream of the version table
-- go. A removal ends the organization's bound grants best-effort; it no longer stages a hold.
DELETE FROM web_uts_authority.uts_web_authority_versions WHERE stream = 'organization';
--> statement-breakpoint
ALTER TABLE web_uts_authority.uts_web_authority_versions DROP COLUMN IF EXISTS workos_organization_id;
--> statement-breakpoint
DROP TABLE IF EXISTS web_uts_authority.uts_web_organization_authority_intents;
