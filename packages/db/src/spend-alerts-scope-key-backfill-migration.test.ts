import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import pg from 'pg';
import { computeDatabaseUrl, getDatabaseClientConfig } from './database-url';

const MIGRATION_FILE = '0548_normalize_spend_alert_scope_keys.sql';
const BREAKPOINT = '--> statement-breakpoint';

function migrationStatements(): string[] {
  const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
  return sql
    .split(BREAKPOINT)
    .map(statement => statement.trim())
    .filter(statement => statement.length > 0);
}

describe('spend alert scope key backfill migration', () => {
  it('collapses mixed-case organization settings and normalizes scope keys', async () => {
    const pool = new pg.Pool({
      ...getDatabaseClientConfig(computeDatabaseUrl()),
      max: 1,
      connectionTimeoutMillis: 10_000,
    });
    const client = await pool.connect();
    const orgId = '123e4567-e89b-12d3-a456-426614174000';
    const otherOrgId = '223e4567-e89b-12d3-a456-426614174000';
    const thirdOrgId = '323e4567-e89b-12d3-a456-426614174000';
    const uppercaseOrgKey = `org:${orgId.toUpperCase()}`;
    const canonicalOrgKey = `org:${orgId}`;
    const uppercaseOtherOrgKey = `org:${otherOrgId.toUpperCase()}`;
    const canonicalOtherOrgKey = `org:${otherOrgId}`;
    const uppercaseThirdOrgKey = `org:${thirdOrgId.toUpperCase()}`;
    const canonicalThirdOrgKey = `org:${thirdOrgId}`;
    const personalKey = 'user:OAuth/MixedCase';
    const malformedKey = 'org:NOT-A-UUID';

    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL search_path = pg_temp, public');
      await client.query(`
        CREATE TEMP TABLE spend_alert_settings (
          id uuid PRIMARY KEY,
          scope_key text NOT NULL UNIQUE,
          kilo_user_id text,
          organization_id uuid,
          enabled boolean NOT NULL DEFAULT false,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TEMP TABLE spend_alert_rules (
          id uuid PRIMARY KEY,
          settings_id uuid NOT NULL REFERENCES spend_alert_settings(id) ON DELETE CASCADE,
          kind text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (settings_id, kind)
        );
        CREATE TEMP TABLE spend_alert_rule_state (
          rule_id uuid PRIMARY KEY REFERENCES spend_alert_rules(id) ON DELETE CASCADE,
          firing boolean NOT NULL DEFAULT false
        );
        CREATE TEMP TABLE spend_alert_deliveries (
          id uuid PRIMARY KEY,
          dedupe_key text NOT NULL UNIQUE,
          scope_key text NOT NULL,
          rule_id uuid REFERENCES spend_alert_rules(id) ON DELETE SET NULL,
          status text NOT NULL DEFAULT 'pending',
          created_at timestamptz NOT NULL DEFAULT now()
        );
      `);

      const oldSettingsId = '00000000-0000-4000-8000-000000000001';
      const newSettingsId = '00000000-0000-4000-8000-000000000002';
      const otherSettingsId = '00000000-0000-4000-8000-000000000003';
      const personalSettingsId = '00000000-0000-4000-8000-000000000004';
      const malformedSettingsId = '00000000-0000-4000-8000-000000000005';
      const oldThirdSettingsId = '00000000-0000-4000-8000-000000000006';
      const thirdSettingsId = '00000000-0000-4000-8000-000000000007';
      const oldRuleId = '00000000-0000-4000-8000-000000000011';
      const newRuleId = '00000000-0000-4000-8000-000000000012';
      const otherRuleId = '00000000-0000-4000-8000-000000000013';
      const thirdRuleId = '00000000-0000-4000-8000-000000000014';
      const sentDeliveryId = '00000000-0000-4000-8000-000000000021';
      const pendingDuplicateId = '00000000-0000-4000-8000-000000000022';
      const legacyDeliveryId = '00000000-0000-4000-8000-000000000023';
      const personalDeliveryId = '00000000-0000-4000-8000-000000000024';
      const dedupeSuffix = 'threshold:email:2026-01-01T00:00:00.000Z:armed';

      await client.query(
        `
        INSERT INTO spend_alert_settings
          (id, scope_key, organization_id, enabled, created_at, updated_at)
        VALUES
          ($1, $2, $3, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
          ($4, $5, $3, false, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'),
          ($6, $7, $8, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
          ($9, $10, NULL, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
          ($11, $12, NULL, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
          ($13, $14, $15, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
          ($16, $17, $15, true, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')
        `,
        [
          oldSettingsId,
          uppercaseOrgKey,
          orgId,
          newSettingsId,
          canonicalOrgKey,
          otherSettingsId,
          uppercaseOtherOrgKey,
          otherOrgId,
          personalSettingsId,
          personalKey,
          malformedSettingsId,
          malformedKey,
          oldThirdSettingsId,
          uppercaseThirdOrgKey,
          thirdOrgId,
          thirdSettingsId,
          canonicalThirdOrgKey,
        ]
      );
      await client.query(
        `
        INSERT INTO spend_alert_rules (id, settings_id, kind)
        VALUES
          ($1, $2, 'threshold'),
          ($3, $4, 'threshold'),
          ($5, $6, 'threshold'),
          ($7, $8, 'anomaly')
        `,
        [
          oldRuleId,
          oldSettingsId,
          newRuleId,
          newSettingsId,
          otherRuleId,
          otherSettingsId,
          thirdRuleId,
          oldThirdSettingsId,
        ]
      );
      await client.query(
        `
        INSERT INTO spend_alert_rule_state (rule_id, firing)
        VALUES ($1, true), ($2, true), ($3, true)
        `,
        [oldRuleId, otherRuleId, thirdRuleId]
      );
      await client.query(
        `
        INSERT INTO spend_alert_deliveries
          (id, dedupe_key, scope_key, rule_id, status, created_at)
        VALUES
          ($1, $2, $3, $4, 'sent', '2026-01-01T00:00:00Z'),
          ($5, $6, $7, $8, 'pending', '2026-01-01T01:00:00Z'),
          ($9, 'legacy-delivery', $3, $8, 'pending', '2026-01-01T02:00:00Z'),
          ($10, $11, $12, NULL, 'pending', '2026-01-01T03:00:00Z')
        `,
        [
          sentDeliveryId,
          `${uppercaseOrgKey}:${dedupeSuffix}`,
          uppercaseOrgKey,
          oldRuleId,
          pendingDuplicateId,
          `${canonicalOrgKey}:${dedupeSuffix}`,
          canonicalOrgKey,
          newRuleId,
          legacyDeliveryId,
          personalDeliveryId,
          `${personalKey}:${dedupeSuffix}`,
          personalKey,
        ]
      );

      for (const statement of migrationStatements()) {
        await client.query(statement);
      }

      const settings = await client.query<{ id: string; scope_key: string; enabled: boolean }>(
        'SELECT id, scope_key, enabled FROM spend_alert_settings ORDER BY id'
      );
      expect(settings.rows).toEqual([
        { id: newSettingsId, scope_key: canonicalOrgKey, enabled: false },
        { id: otherSettingsId, scope_key: canonicalOtherOrgKey, enabled: true },
        { id: personalSettingsId, scope_key: personalKey, enabled: true },
        { id: malformedSettingsId, scope_key: malformedKey, enabled: true },
        { id: thirdSettingsId, scope_key: canonicalThirdOrgKey, enabled: true },
      ]);

      const rules = await client.query<{ id: string; settings_id: string }>(
        'SELECT id, settings_id FROM spend_alert_rules ORDER BY id'
      );
      expect(rules.rows).toEqual([
        { id: newRuleId, settings_id: newSettingsId },
        { id: otherRuleId, settings_id: otherSettingsId },
        { id: thirdRuleId, settings_id: thirdSettingsId },
      ]);

      const ruleStates = await client.query<{ rule_id: string; firing: boolean }>(
        'SELECT rule_id, firing FROM spend_alert_rule_state ORDER BY rule_id'
      );
      expect(ruleStates.rows).toEqual([
        { rule_id: otherRuleId, firing: true },
        { rule_id: thirdRuleId, firing: true },
      ]);

      const deliveries = await client.query<{
        id: string;
        dedupe_key: string;
        scope_key: string;
        rule_id: string | null;
      }>(
        'SELECT id, dedupe_key, scope_key, rule_id FROM spend_alert_deliveries ORDER BY created_at'
      );
      expect(deliveries.rows).toEqual([
        {
          id: sentDeliveryId,
          dedupe_key: `${canonicalOrgKey}:${dedupeSuffix}`,
          scope_key: canonicalOrgKey,
          rule_id: null,
        },
        {
          id: legacyDeliveryId,
          dedupe_key: 'legacy-delivery',
          scope_key: canonicalOrgKey,
          rule_id: newRuleId,
        },
        {
          id: personalDeliveryId,
          dedupe_key: `${personalKey}:${dedupeSuffix}`,
          scope_key: personalKey,
          rule_id: null,
        },
      ]);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});
