-- Older releases stored the caller's organization UUID casing in the scope key
-- (`org:<uuid>`), so one organization could have rows under multiple casings.
-- Normalize every such key to lowercase. When casings collide on the same
-- organization, keep the most recently updated row so the latest configuration
-- and its rules survive, breaking ties in favor of canonical casing.
WITH ranked AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY lower(substring(scope_key FROM 5))
      ORDER BY
        updated_at DESC,
        (scope_key = 'org:' || lower(substring(scope_key FROM 5))) DESC,
        id DESC
    ) AS position
  FROM "spend_alert_settings"
  WHERE scope_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
)
DELETE FROM "spend_alert_settings" AS settings
USING ranked
WHERE settings.id = ranked.id
  AND ranked.position > 1;
--> statement-breakpoint
UPDATE "spend_alert_settings"
SET scope_key = 'org:' || lower(substring(scope_key FROM 5))
WHERE scope_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND scope_key <> 'org:' || lower(substring(scope_key FROM 5));
