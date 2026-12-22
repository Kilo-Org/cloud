import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cloud_billing_sku,
  compute_usage_charge,
  microdollar_usage,
  organizations,
  spend_alert_deliveries,
  spend_alert_rule_state,
  spend_alert_rules,
  spend_alert_settings,
  type NewSpendAlertRule,
} from '@kilocode/db/schema';
import { provisionComputeUsageChargePartitions } from '@/lib/usage-partitions';
import { organizationScopeKey, personalScopeKey } from './settings';
import { createSpendAlertSweepStore, runSpendAlertSweep } from './sweep';

const now = new Date('2026-06-15T12:30:00Z');
const skuId = `compute-alert-${crypto.randomUUID()}`;

function hoursAgo(hours: number) {
  return new Date(now.getTime() - hours * 3_600_000).toISOString();
}

function charge(userId: string | null, orgId: string | null, hours: number, amount: number) {
  return {
    usage_source: 'compute-alert-test',
    usage_source_id: crypto.randomUUID(),
    user_id: userId,
    organization_id: orgId,
    cloud_billing_sku_id: skuId,
    quantity: String(amount / 10_000),
    rate_cents_per_unit: '1',
    amount_microdollars: amount,
    created_at: hoursAgo(hours),
  };
}

async function fixture(
  scope: 'personal' | 'organization',
  rule: Omit<NewSpendAlertRule, 'settings_id'>
) {
  const user = await insertTestUser();
  const orgId = scope === 'organization' ? crypto.randomUUID() : null;
  if (orgId !== null) {
    await db.insert(organizations).values({
      id: orgId,
      name: 'Compute alert organization',
      created_by_kilo_user_id: user.id,
    });
  }
  const scopeKey = orgId === null ? personalScopeKey(user.id) : organizationScopeKey(orgId);
  const payerUserId = orgId === null ? user.id : null;
  const [settings] = await db
    .insert(spend_alert_settings)
    .values({
      scope_key: scopeKey,
      kilo_user_id: payerUserId,
      organization_id: orgId,
      enabled: true,
    })
    .returning();
  const [storedRule] = await db
    .insert(spend_alert_rules)
    .values({
      settings_id: settings.id,
      ...rule,
    })
    .returning();
  return {
    scopeKey,
    ruleId: storedRule.id,
    compute: (hours: number, amount: number) => charge(payerUserId, orgId, hours, amount),
    model: (hours: number, cost: number) => ({
      kilo_user_id: user.id,
      organization_id: orgId,
      cost,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: hoursAgo(hours),
    }),
    deliveries: () =>
      db
        .select()
        .from(spend_alert_deliveries)
        .where(eq(spend_alert_deliveries.scope_key, scopeKey)),
  };
}

describe('PostgreSQL spend alert sweep', () => {
  beforeAll(async () => {
    const { errors } = await provisionComputeUsageChargePartitions(db, new Date(hoursAgo(721)));
    expect(errors).toEqual([]);
  });

  beforeEach(async () => {
    // Start with unbuilt model hours and no candidates left over from other tests.
    await cleanupDbForTest();
    await db.insert(cloud_billing_sku).values({
      id: skuId,
      name: 'Compute alert fixture',
      unit: 'second',
      rate_cents_per_unit: '1',
    });
  });

  it.each(['personal', 'organization'] as const)(
    'fires one %s threshold from compute alone and re-arms when disabled',
    async scope => {
      const { scopeKey, ruleId, compute, deliveries } = await fixture(scope, {
        kind: 'threshold',
        threshold_microdollars: 5_000_000,
        window_hours: 24,
      });
      await db.insert(compute_usage_charge).values(compute(0, 6_000_000));
      const store = createSpendAlertSweepStore(db);
      await runSpendAlertSweep(db, { store }, { now });
      await runSpendAlertSweep(db, { store }, { now });
      expect(await deliveries()).toMatchObject([
        { kind: 'threshold', payload: { valueMicrodollars: 6_000_000 } },
      ]);

      const setEnabled = (enabled: boolean) =>
        db
          .update(spend_alert_settings)
          .set({ enabled })
          .where(eq(spend_alert_settings.scope_key, scopeKey));
      await setEnabled(false);
      await runSpendAlertSweep(db, { store }, { now });
      const [state] = await db
        .select()
        .from(spend_alert_rule_state)
        .where(eq(spend_alert_rule_state.rule_id, ruleId));
      expect(state.firing).toBe(false);
      expect(await deliveries()).toHaveLength(1);

      // A new episode in the same hour needs its own dedupe key.
      await setEnabled(true);
      const later = new Date(now.getTime() + 5 * 60_000);
      await runSpendAlertSweep(db, { store }, { now: later });
      await runSpendAlertSweep(db, { store }, { now: later });
      expect(await deliveries()).toHaveLength(2);
    }
  );

  it.each(['personal', 'organization'] as const)(
    'combines current and historical model and compute spend in the %s 30-day window',
    async scope => {
      const { scopeKey, model, compute, deliveries } = await fixture(scope, {
        kind: 'threshold',
        threshold_microdollars: 10_000_000,
        window_hours: 720,
      });
      await db
        .insert(microdollar_usage)
        .values([model(0, 1_000_000), model(719, 2_000_000), model(721, 20_000_000)]);
      await db
        .insert(compute_usage_charge)
        .values([compute(0, 3_000_000), compute(719, 4_000_000), compute(721, 30_000_000)]);
      const store = createSpendAlertSweepStore(db);
      const snapshot = (await store.loadScopeSnapshots([scopeKey], now)).get(scopeKey);
      expect(snapshot?.currentHourMicrodollars).toBe(4_000_000);
      expect(snapshot?.windowMicrodollars[720]).toBe(10_000_000);
      await runSpendAlertSweep(db, { store }, { now });
      expect(await deliveries()).toMatchObject([
        { kind: 'threshold', payload: { valueMicrodollars: 10_000_000, windowHours: 720 } },
      ]);
    }
  );

  it('ignores stored organization keys whose UUID casing is not canonical', async () => {
    const user = await insertTestUser();
    const organizationId = crypto.randomUUID();
    await db.insert(organizations).values({
      id: organizationId,
      name: 'Legacy scope key organization',
      created_by_kilo_user_id: user.id,
    });
    const legacyScopeKey = `org:${organizationId.toUpperCase()}`;
    const [settings] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: legacyScopeKey,
        organization_id: organizationId,
        enabled: true,
      })
      .returning();
    await db.insert(spend_alert_rules).values({
      settings_id: settings.id,
      kind: 'threshold',
      threshold_microdollars: 1_000_000,
      window_hours: 24,
    });
    await db.insert(compute_usage_charge).values(charge(null, organizationId, 0, 5_000_000));

    const store = createSpendAlertSweepStore(db);
    const load = jest.spyOn(store, 'loadScopeSnapshots');
    const result = await runSpendAlertSweep(db, { store }, { now });

    expect(result.candidateScopes).toBe(0);
    expect(load).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(spend_alert_deliveries)
        .where(eq(spend_alert_deliveries.scope_key, legacyScopeKey))
    ).toHaveLength(0);
  });

  it('evaluates enabled scopes even without recent usage and skips disabled idle and unsaved scopes', async () => {
    const rule = {
      kind: 'threshold',
      threshold_microdollars: 5_000_000,
      window_hours: 168,
    } as const;
    const historical = await fixture('personal', rule);
    const idle = await fixture('personal', rule);
    const disabled = await fixture('personal', rule);
    await db
      .update(spend_alert_settings)
      .set({ enabled: false })
      .where(eq(spend_alert_settings.scope_key, disabled.scopeKey));
    const unsaved = await insertTestUser();
    await db
      .insert(compute_usage_charge)
      .values([
        historical.compute(48, 6_000_000),
        historical.compute(192, 8_000_000),
        disabled.compute(0, 9_000_000),
        charge(unsaved.id, null, 0, 10_000_000),
      ]);

    const store = createSpendAlertSweepStore(db);
    const load = jest.spyOn(store, 'loadScopeSnapshots');
    await runSpendAlertSweep(db, { store }, { now });
    const candidates = load.mock.calls.flatMap(([keys]) => keys);
    expect(candidates).toContain(historical.scopeKey);
    expect(candidates).toContain(idle.scopeKey);
    expect(candidates).not.toContain(disabled.scopeKey);
    expect(candidates).not.toContain(personalScopeKey(unsaved.id));
    expect(await historical.deliveries()).toMatchObject([
      { kind: 'threshold', payload: { valueMicrodollars: 6_000_000, windowHours: 168 } },
    ]);
  });

  it('uses the correct history for mixed monthly and daily rules in the same sweep', async () => {
    const daily = await fixture('personal', {
      kind: 'threshold',
      threshold_microdollars: 1_000_000,
      window_hours: 24,
    });
    const monthly = await fixture('organization', {
      kind: 'threshold',
      threshold_microdollars: 1_000_000,
      window_hours: 720,
    });
    await db
      .insert(microdollar_usage)
      .values([daily.model(24, 5_000_000), daily.model(0, 500_000), monthly.model(500, 2_000_000)]);
    const store = createSpendAlertSweepStore(db);
    await runSpendAlertSweep(db, { store }, { now });
    expect(await daily.deliveries()).toHaveLength(0);
    expect(await monthly.deliveries()).toMatchObject([
      { payload: { valueMicrodollars: 2_000_000, windowHours: 720 } },
    ]);
  });

  it('includes historical compute in the anomaly baseline and fires once for a compute-only increase', async () => {
    const { scopeKey, compute, deliveries } = await fixture('personal', {
      kind: 'anomaly',
      multiplier_basis_points: 300,
    });
    await db
      .insert(compute_usage_charge)
      .values([
        ...Array.from({ length: 24 }, (_, hour) => compute(hour + 1, 1_000_000)),
        compute(0, 6_000_000),
      ]);
    const store = createSpendAlertSweepStore(db);
    const snapshot = (await store.loadScopeSnapshots([scopeKey], now)).get(scopeKey);
    expect(snapshot?.baselineHourlyMicrodollars).toBe(1_000_000);
    expect(snapshot?.currentHourMicrodollars).toBe(6_000_000);
    await runSpendAlertSweep(db, { store }, { now });
    await runSpendAlertSweep(db, { store }, { now });
    expect(await deliveries()).toMatchObject([
      {
        kind: 'anomaly',
        payload: { baselineHourlyMicrodollars: 1_000_000, valueMicrodollars: 6_000_000 },
      },
    ]);
  });
});
