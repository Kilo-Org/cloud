ALTER TABLE deploy_token ADD COLUMN intended_routes_by_script text;--> statement-breakpoint
ALTER TABLE deploy_token ADD COLUMN grant_fingerprint text;--> statement-breakpoint
ALTER TABLE deploy_token ADD COLUMN policy_identity_digest text;
