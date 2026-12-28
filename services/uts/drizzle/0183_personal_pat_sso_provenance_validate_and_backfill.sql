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
  AND pat.sso_connection_id IS NULL;--> statement-breakpoint
-- Backfill active personal PATs minted from a device session whose active refresh grants carry a
-- single unambiguous non-null WorkOS SSO proof.
WITH device_sso AS (
  SELECT
    rg.device_session_id,
    rg.account_id,
    min(rg.selected_sso_organization) AS sso_organization_id,
    min(rg.selected_sso_connection) AS sso_connection_id
  FROM uts.refresh_grants AS rg
  WHERE rg.status = 'active'
    AND rg.selected_sso_organization IS NOT NULL
    AND rg.selected_sso_connection IS NOT NULL
  GROUP BY rg.device_session_id, rg.account_id
  HAVING count(DISTINCT (rg.selected_sso_organization, rg.selected_sso_connection)) = 1
)
UPDATE uts.personal_access_tokens AS pat
SET
  sso_organization_id = ds.sso_organization_id,
  sso_connection_id = ds.sso_connection_id
FROM uts.gate_passes AS pass
JOIN device_sso AS ds
  ON ds.device_session_id = pass.device_session_id
  AND ds.account_id = pass.account_id
WHERE pat.gate_pass_id = pass.id
  AND pat.account_id = pass.account_id
  AND pat.org_id IS NULL
  AND pat.status = 'active'
  AND pat.sso_organization_id IS NULL
  AND pat.sso_connection_id IS NULL;
