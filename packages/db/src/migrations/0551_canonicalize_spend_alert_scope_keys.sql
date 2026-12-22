-- Organization spend-alert rows may carry the UUID casing a caller supplied in
-- their scope_key. Keep one row per organization, preferring the most recently
-- updated settings (then the canonical key), and rewrite the survivor to the
-- lowercase key the application reads and writes.
WITH ranked AS (
	SELECT
		id,
		row_number() OVER (
			PARTITION BY organization_id
			ORDER BY updated_at DESC, (scope_key = 'org:' || organization_id::text) DESC, id
		) AS row_rank
	FROM "spend_alert_settings"
	WHERE organization_id IS NOT NULL
)
DELETE FROM "spend_alert_settings" AS settings
USING ranked
WHERE settings.id = ranked.id
	AND ranked.row_rank > 1;
--> statement-breakpoint
UPDATE "spend_alert_settings"
SET scope_key = 'org:' || organization_id::text
WHERE organization_id IS NOT NULL
	AND scope_key <> 'org:' || organization_id::text;
