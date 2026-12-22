-- Organization spend-alert settings are addressed by `org:<lowercase uuid>`.
-- Earlier saves could store another casing for the same organization, leaving
-- rows the settings router can no longer reach while the sweep still selects
-- them. Keep the most recently updated row per organization (preferring the
-- canonical row on a tie), then normalize the remaining keys to one canonical
-- key so the unique scope index still holds.
WITH ranked AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY organization_id
      ORDER BY
        updated_at DESC,
        (scope_key = 'org:' || organization_id::text) DESC,
        id DESC
    ) AS scope_rank
  FROM spend_alert_settings
  WHERE organization_id IS NOT NULL
)
DELETE FROM spend_alert_settings
WHERE id IN (
  SELECT id FROM ranked WHERE scope_rank > 1
);
--> statement-breakpoint
UPDATE spend_alert_settings
SET scope_key = 'org:' || organization_id::text
WHERE organization_id IS NOT NULL
  AND scope_key <> 'org:' || organization_id::text;
