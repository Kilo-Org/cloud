-- Lowercase organization scope keys written before organization ids were
-- canonicalized. When both casings exist for one organization, keep the newest
-- settings row, adopt any rule kind it is missing from a duplicate row, and
-- remove the duplicate settings row. Rules and their state follow the kept
-- settings row, and legacy delivery scope keys are lowercased too.
DO $$
BEGIN
  CREATE TEMP TABLE tmp_spend_alert_scope_keeper ON COMMIT DROP AS
  WITH ranked AS (
    SELECT
      id,
      organization_id,
      'org:' || organization_id::text AS canonical_scope_key,
      row_number() OVER (
        PARTITION BY organization_id
        ORDER BY updated_at DESC, created_at DESC, id DESC
      ) AS position
    FROM spend_alert_settings
    WHERE organization_id IS NOT NULL
      AND lower(scope_key) = 'org:' || organization_id::text
  )
  SELECT id AS settings_id, organization_id, canonical_scope_key
  FROM ranked
  WHERE position = 1;

  CREATE TEMP TABLE tmp_spend_alert_rule_keeper ON COMMIT DROP AS
  WITH ranked AS (
    SELECT
      rule.id AS rule_id,
      rule.kind,
      settings.organization_id,
      keeper.settings_id AS target_settings_id,
      row_number() OVER (
        PARTITION BY settings.organization_id, rule.kind
        ORDER BY
          CASE WHEN keeper.settings_id = rule.settings_id THEN 0 ELSE 1 END,
          rule.updated_at DESC,
          rule.created_at DESC,
          rule.id DESC
      ) AS position
    FROM spend_alert_rules rule
    JOIN spend_alert_settings settings ON settings.id = rule.settings_id
    JOIN tmp_spend_alert_scope_keeper keeper
      ON keeper.organization_id = settings.organization_id
  )
  SELECT rule_id, target_settings_id
  FROM ranked
  WHERE position = 1;

  DELETE FROM spend_alert_rules rule
  USING spend_alert_settings settings, tmp_spend_alert_scope_keeper scope_keeper
  WHERE rule.settings_id = settings.id
    AND scope_keeper.organization_id = settings.organization_id
    AND NOT EXISTS (
      SELECT 1
      FROM tmp_spend_alert_rule_keeper keeper
      WHERE keeper.rule_id = rule.id
    );

  UPDATE spend_alert_rules rule
  SET settings_id = keeper.target_settings_id
  FROM tmp_spend_alert_rule_keeper keeper
  WHERE rule.id = keeper.rule_id
    AND rule.settings_id <> keeper.target_settings_id;

  DELETE FROM spend_alert_settings settings
  USING tmp_spend_alert_scope_keeper keeper
  WHERE settings.organization_id = keeper.organization_id
    AND settings.id <> keeper.settings_id;

  UPDATE spend_alert_settings settings
  SET scope_key = keeper.canonical_scope_key
  FROM tmp_spend_alert_scope_keeper keeper
  WHERE settings.id = keeper.settings_id
    AND settings.scope_key <> keeper.canonical_scope_key;

  UPDATE spend_alert_deliveries
  SET scope_key = lower(scope_key)
  WHERE scope_key ~ '^org:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$'
    AND scope_key <> lower(scope_key);
END $$;
