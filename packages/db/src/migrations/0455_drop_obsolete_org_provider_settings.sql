-- Data-only: strip the obsolete `provider_deny_list` and `provider_policy_mode` organization
-- settings keys, which nothing reads and which `OrganizationSettingsSchema` no longer declares.
-- The rows are locked in id order first, the order the model allow list reconcile and other
-- batched organization writers use, so this update cannot deadlock with them.
SELECT id FROM organizations
WHERE settings ?| array['provider_deny_list', 'provider_policy_mode']
ORDER BY id
FOR UPDATE;
--> statement-breakpoint
UPDATE organizations
SET settings = settings - 'provider_deny_list' - 'provider_policy_mode'
WHERE settings ?| array['provider_deny_list', 'provider_policy_mode'];
