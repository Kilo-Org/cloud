import { describe, expect, it } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  spend_alert_deliveries,
  spend_alert_rule_state,
  spend_alert_rules,
  spend_alert_settings,
} from '@kilocode/db/schema';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { organizationScopeKey } from './settings';

function migrationSql(): string {
  const migrationsDir = path.resolve(__dirname, '../../../../../packages/db/src/migrations');
  const journal = JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf8')
  ) as { entries: { tag: string }[] };
  const entry = journal.entries.find(candidate =>
    candidate.tag.endsWith('normalize_spend_alert_org_scope_keys')
  );
  if (!entry) throw new Error('missing organization scope key migration');
  return fs.readFileSync(path.join(migrationsDir, `${entry.tag}.sql`), 'utf8');
}

function mixedCase(uuid: string): string {
  return [...uuid]
    .map((character, index) => (index % 2 === 0 ? character.toUpperCase() : character))
    .join('');
}

describe('spend alert organization scope key migration', () => {
  it('normalizes legacy scope keys and merges duplicate settings rows', async () => {
    const createdOrganizationIds: string[] = [];
    const createdDeliveryKeys: string[] = [];
    try {
      const mergedOrganization = await createOrganization('Legacy scope merge');
      const renamedOrganization = await createOrganization('Legacy scope rename');
      createdOrganizationIds.push(mergedOrganization.id, renamedOrganization.id);

      const oldestSettingsId = crypto.randomUUID();
      const middleSettingsId = crypto.randomUUID();
      const newestSettingsId = crypto.randomUUID();
      const oldestThresholdRuleId = crypto.randomUUID();
      const oldestAnomalyRuleId = crypto.randomUUID();
      const middleThresholdRuleId = crypto.randomUUID();
      const newestThresholdRuleId = crypto.randomUUID();
      const renamedSettingsId = crypto.randomUUID();
      const renamedThresholdRuleId = crypto.randomUUID();
      const deliveryKey = `migration-test:${crypto.randomUUID()}`;
      createdDeliveryKeys.push(deliveryKey);

      await db.insert(spend_alert_settings).values([
        {
          id: oldestSettingsId,
          scope_key: organizationScopeKey(mergedOrganization.id.toUpperCase()),
          organization_id: mergedOrganization.id,
          enabled: true,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-02T00:00:00.000Z',
        },
        {
          id: middleSettingsId,
          scope_key: organizationScopeKey(mergedOrganization.id),
          organization_id: mergedOrganization.id,
          enabled: false,
          created_at: '2026-01-03T00:00:00.000Z',
          updated_at: '2026-01-04T00:00:00.000Z',
        },
        {
          id: newestSettingsId,
          scope_key: organizationScopeKey(mixedCase(mergedOrganization.id)),
          organization_id: mergedOrganization.id,
          enabled: true,
          created_at: '2026-01-05T00:00:00.000Z',
          updated_at: '2026-01-06T00:00:00.000Z',
        },
        {
          id: renamedSettingsId,
          scope_key: organizationScopeKey(renamedOrganization.id.toUpperCase()),
          organization_id: renamedOrganization.id,
          enabled: true,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-02T00:00:00.000Z',
        },
      ]);

      await db.insert(spend_alert_rules).values([
        {
          id: oldestThresholdRuleId,
          settings_id: oldestSettingsId,
          kind: 'threshold',
          threshold_microdollars: 1_000_000,
          window_hours: 24,
        },
        {
          id: oldestAnomalyRuleId,
          settings_id: oldestSettingsId,
          kind: 'anomaly',
          multiplier_basis_points: 300,
        },
        {
          id: middleThresholdRuleId,
          settings_id: middleSettingsId,
          kind: 'threshold',
          threshold_microdollars: 2_000_000,
          window_hours: 24,
        },
        {
          id: newestThresholdRuleId,
          settings_id: newestSettingsId,
          kind: 'threshold',
          threshold_microdollars: 3_000_000,
          window_hours: 24,
        },
        {
          id: renamedThresholdRuleId,
          settings_id: renamedSettingsId,
          kind: 'threshold',
          threshold_microdollars: 4_000_000,
          window_hours: 24,
        },
      ]);

      await db.insert(spend_alert_rule_state).values([
        {
          rule_id: oldestThresholdRuleId,
          firing: true,
          condition_started_at: '2026-01-02T00:00:00.000Z',
        },
        {
          rule_id: oldestAnomalyRuleId,
          firing: true,
          condition_started_at: '2026-01-02T01:00:00.000Z',
        },
        {
          rule_id: renamedThresholdRuleId,
          firing: true,
          condition_started_at: '2026-01-02T02:00:00.000Z',
        },
      ]);

      await db.insert(spend_alert_deliveries).values({
        dedupe_key: deliveryKey,
        scope_key: organizationScopeKey(mergedOrganization.id.toUpperCase()),
        kind: 'threshold',
        channel: 'email',
      });

      for (const statement of migrationSql()
        .split('--> statement-breakpoint')
        .map(part => part.trim())
        .filter(Boolean)) {
        await db.execute(sql.raw(statement));
      }

      const mergedSettings = await db
        .select({
          id: spend_alert_settings.id,
          scopeKey: spend_alert_settings.scope_key,
          enabled: spend_alert_settings.enabled,
        })
        .from(spend_alert_settings)
        .where(eq(spend_alert_settings.organization_id, mergedOrganization.id));
      expect(mergedSettings).toEqual([
        {
          id: newestSettingsId,
          scopeKey: organizationScopeKey(mergedOrganization.id),
          enabled: true,
        },
      ]);

      const mergedRules = await db
        .select({
          id: spend_alert_rules.id,
          kind: spend_alert_rules.kind,
          thresholdMicrodollars: spend_alert_rules.threshold_microdollars,
          multiplierBasisPoints: spend_alert_rules.multiplier_basis_points,
        })
        .from(spend_alert_rules)
        .where(eq(spend_alert_rules.settings_id, newestSettingsId));
      expect(mergedRules).toEqual(
        expect.arrayContaining([
          {
            id: newestThresholdRuleId,
            kind: 'threshold',
            thresholdMicrodollars: 3_000_000,
            multiplierBasisPoints: null,
          },
          {
            id: oldestAnomalyRuleId,
            kind: 'anomaly',
            thresholdMicrodollars: null,
            multiplierBasisPoints: 300,
          },
        ])
      );
      expect(mergedRules).toHaveLength(2);

      const remainingRuleIds = await db
        .select({ id: spend_alert_rules.id })
        .from(spend_alert_rules)
        .where(
          inArray(spend_alert_rules.id, [
            oldestThresholdRuleId,
            middleThresholdRuleId,
            newestThresholdRuleId,
            oldestAnomalyRuleId,
          ])
        );
      expect(new Set(remainingRuleIds.map(row => row.id))).toEqual(
        new Set([newestThresholdRuleId, oldestAnomalyRuleId])
      );

      const adoptedState = await db
        .select({ firing: spend_alert_rule_state.firing })
        .from(spend_alert_rule_state)
        .where(eq(spend_alert_rule_state.rule_id, oldestAnomalyRuleId));
      expect(adoptedState).toEqual([{ firing: true }]);
      const droppedStates = await db
        .select({ ruleId: spend_alert_rule_state.rule_id })
        .from(spend_alert_rule_state)
        .where(
          inArray(spend_alert_rule_state.rule_id, [
            oldestThresholdRuleId,
            middleThresholdRuleId,
            newestThresholdRuleId,
          ])
        );
      expect(droppedStates).toEqual([]);

      const renamedSettings = await db
        .select({
          id: spend_alert_settings.id,
          scopeKey: spend_alert_settings.scope_key,
        })
        .from(spend_alert_settings)
        .where(eq(spend_alert_settings.organization_id, renamedOrganization.id));
      expect(renamedSettings).toEqual([
        { id: renamedSettingsId, scopeKey: organizationScopeKey(renamedOrganization.id) },
      ]);
      const renamedRules = await db
        .select({ id: spend_alert_rules.id })
        .from(spend_alert_rules)
        .where(eq(spend_alert_rules.settings_id, renamedSettingsId));
      expect(renamedRules).toEqual([{ id: renamedThresholdRuleId }]);
      const renamedState = await db
        .select({ firing: spend_alert_rule_state.firing })
        .from(spend_alert_rule_state)
        .where(eq(spend_alert_rule_state.rule_id, renamedThresholdRuleId));
      expect(renamedState).toEqual([{ firing: true }]);

      const delivery = await db
        .select({ scopeKey: spend_alert_deliveries.scope_key })
        .from(spend_alert_deliveries)
        .where(eq(spend_alert_deliveries.dedupe_key, deliveryKey));
      expect(delivery).toEqual([{ scopeKey: organizationScopeKey(mergedOrganization.id) }]);
    } finally {
      if (createdDeliveryKeys.length > 0) {
        await db
          .delete(spend_alert_deliveries)
          .where(inArray(spend_alert_deliveries.dedupe_key, createdDeliveryKeys));
      }
      if (createdOrganizationIds.length > 0) {
        await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
      }
    }
  });
});
