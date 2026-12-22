-- Organization scope keys store a UUID that Postgres returns in canonical
-- lowercase. Rows written before scope keys were canonicalized may use other
-- casings of the same UUID and repeat the organization across several settings
-- rows. Collapse each organization onto its most recently updated settings row,
-- then rewrite the remaining keys into canonical lowercase form. Rules and
-- rule state stay attached to the surviving settings row; missing rule kinds
-- from duplicate rows are moved over before the stale settings rows are
-- removed and their remaining dependent rules cascade.
WITH ranked_settings AS (
  SELECT
    id,
    lower(scope_key) AS canonical_scope_key,
    row_number() OVER (
      PARTITION BY lower(scope_key)
      ORDER BY
        updated_at DESC,
        created_at DESC,
        (scope_key = lower(scope_key)) DESC,
        id DESC
    ) AS row_rank
  FROM spend_alert_settings
  WHERE scope_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
),
surviving_settings AS (
  SELECT canonical_scope_key, id AS settings_id
  FROM ranked_settings
  WHERE row_rank = 1
),
movable_rules AS (
  SELECT
    rule.id AS rule_id,
    survivor.settings_id AS survivor_settings_id,
    row_number() OVER (
      PARTITION BY survivor.settings_id, rule.kind
      ORDER BY rule.updated_at DESC, rule.id DESC
    ) AS rule_rank
  FROM ranked_settings AS duplicate
  JOIN surviving_settings AS survivor
    ON survivor.canonical_scope_key = duplicate.canonical_scope_key
  JOIN spend_alert_rules AS rule
    ON rule.settings_id = duplicate.id
  WHERE duplicate.row_rank > 1
    AND NOT EXISTS (
      SELECT 1
      FROM spend_alert_rules AS existing
      WHERE existing.settings_id = survivor.settings_id
        AND existing.kind = rule.kind
    )
)
UPDATE spend_alert_rules AS rule
SET settings_id = movable.survivor_settings_id
FROM movable_rules AS movable
WHERE rule.id = movable.rule_id
  AND movable.rule_rank = 1;
--> statement-breakpoint
WITH ranked_settings AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY lower(scope_key)
      ORDER BY
        updated_at DESC,
        created_at DESC,
        (scope_key = lower(scope_key)) DESC,
        id DESC
    ) AS row_rank
  FROM spend_alert_settings
  WHERE scope_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
)
DELETE FROM spend_alert_settings AS settings
USING ranked_settings
WHERE settings.id = ranked_settings.id
  AND ranked_settings.row_rank > 1;
--> statement-breakpoint
UPDATE spend_alert_settings
SET scope_key = lower(scope_key)
WHERE scope_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND scope_key <> lower(scope_key);
--> statement-breakpoint
-- Delivery keys carry the same UUID in both scope_key and the leading segment
-- of dedupe_key. Rows that collapse onto one dedupe key describe the same
-- firing episode, so keep the most complete row (sent, then pending, then
-- failed) before rewriting the keys to avoid colliding with the unique index.
WITH normalized_deliveries AS (
  SELECT
    id,
    lower(left(dedupe_key, 40)) || substring(dedupe_key from 41) AS canonical_dedupe_key,
    row_number() OVER (
      PARTITION BY lower(left(dedupe_key, 40)) || substring(dedupe_key from 41)
      ORDER BY
        CASE status WHEN 'sent' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
        created_at ASC,
        id ASC
    ) AS row_rank
  FROM spend_alert_deliveries
  WHERE dedupe_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:'
)
DELETE FROM spend_alert_deliveries AS deliveries
USING normalized_deliveries
WHERE deliveries.id = normalized_deliveries.id
  AND normalized_deliveries.row_rank > 1;
--> statement-breakpoint
UPDATE spend_alert_deliveries
SET scope_key = lower(scope_key)
WHERE scope_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND scope_key <> lower(scope_key);
--> statement-breakpoint
UPDATE spend_alert_deliveries
SET dedupe_key = lower(left(dedupe_key, 40)) || substring(dedupe_key from 41)
WHERE dedupe_key ~* '^org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:'
  AND dedupe_key <> lower(left(dedupe_key, 40)) || substring(dedupe_key from 41);
