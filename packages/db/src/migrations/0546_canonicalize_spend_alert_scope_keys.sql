-- Organization scope keys stored before UUID inputs were normalized can carry
-- uppercase letters. Collapse rows that resolve to the same canonical key onto
-- one row before rewriting the stored key, so the unique index on scope_key is
-- never violated. A row already stored under the canonical key wins; otherwise
-- the most recently updated row wins.
WITH candidate_scope_keys AS (
  SELECT
    id,
    'org:' || lower(substr(scope_key, 5)) AS canonical_key,
    scope_key = ('org:' || lower(substr(scope_key, 5))) AS is_canonical,
    updated_at
  FROM spend_alert_settings
  WHERE scope_key ~ '^org:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
),
ranked_scope_keys AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY canonical_key
      ORDER BY is_canonical DESC, updated_at DESC, id DESC
    ) AS scope_rank
  FROM candidate_scope_keys
)
DELETE FROM spend_alert_settings AS settings
USING ranked_scope_keys
WHERE settings.id = ranked_scope_keys.id
  AND ranked_scope_keys.scope_rank > 1;
--> statement-breakpoint
UPDATE spend_alert_settings
SET scope_key = 'org:' || lower(substr(scope_key, 5))
WHERE scope_key ~ '^org:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  AND scope_key <> ('org:' || lower(substr(scope_key, 5)));
