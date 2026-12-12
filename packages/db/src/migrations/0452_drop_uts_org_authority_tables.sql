-- Web is the sole source of truth for organization authorization: UTS holds no organization mirror
-- and no 2PC organization hold, so the intent rows and the organization stream of the version table
-- go. A removal ends the organization's bound grants best-effort; it no longer stages a hold. The
-- version row keeps `workos_organization_id`: the live Web bundle still selects it, so it is dropped
-- only after every reader names its columns.
DELETE FROM web_uts_authority.uts_web_authority_versions WHERE stream = 'organization';
--> statement-breakpoint
DROP TABLE IF EXISTS web_uts_authority.uts_web_organization_authority_intents;
