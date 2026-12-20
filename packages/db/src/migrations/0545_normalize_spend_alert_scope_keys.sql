-- Data-only: normalize legacy organization spend-alert scope keys to the
-- canonical lowercase `org:<uuid>` form. When an organization already has a
-- canonical settings row, remove the legacy duplicate so the unique scope index
-- leaves one row per organization; otherwise the surviving row is normalized in
-- place. Personal (`user:`) keys and their casing are left untouched.
WITH ranked AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY organization_id
      ORDER BY (scope_key = 'org:' || organization_id::text) DESC, updated_at DESC, id
    ) AS position
  FROM spend_alert_settings
  WHERE organization_id IS NOT NULL
)
DELETE FROM spend_alert_settings AS settings
USING ranked
WHERE settings.id = ranked.id
  AND ranked.position > 1;
--> statement-breakpoint
UPDATE spend_alert_settings
SET scope_key = 'org:' || organization_id::text
WHERE organization_id IS NOT NULL
  AND scope_key <> 'org:' || organization_id::text;
