SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" VALIDATE CONSTRAINT "personal_access_tokens_sso_shape";--> statement-breakpoint
-- Backfill WorkOS SSO provenance on active personal PATs whose creating browser session genuinely
-- proved WorkOS SSO (previously stripped by `createPat` when `org_id IS NULL`). Non-SSO PATs are
-- left untouched.
UPDATE uts.personal_access_tokens AS pat
SET
  sso_organization_id = bs.sso_organization_id,
  sso_connection_id = bs.sso_connection_id
FROM uts.gate_passes AS pass
JOIN uts.browser_sessions AS bs
  ON bs.id = pass.browser_session_id
  AND bs.account_id = pass.account_id
  AND bs.sso_organization_id IS NOT NULL
  AND bs.sso_connection_id IS NOT NULL
WHERE pat.gate_pass_id = pass.id
  AND pat.account_id = pass.account_id
  AND pat.org_id IS NULL
  AND pat.status = 'active'
  AND pat.sso_organization_id IS NULL
  AND pat.sso_connection_id IS NULL;
