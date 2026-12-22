import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  microdollar_usage,
  organizations,
  spend_alert_rule_state,
  spend_alert_rules,
  spend_alert_settings,
  user_notification_preferences,
} from '@kilocode/db/schema';
import { removeUserFromOrganization } from '@/lib/organizations/organization-member-removal';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  authorizedBillingContacts,
  authorizedBillingContactsForOrganizations,
  canonicalOrganizationId,
  effectivePushFor,
  organizationScopeKey,
  parseSpendAlertScopeKey,
  personalScopeKey,
  readSpendAlertSettings,
  saveSpendAlertSettings,
  spendAlertScopeKey,
  type SpendAlertRuleConfig,
} from './settings';
import { effectivePushFor as sharedEffectivePushFor } from './push';
import { isOrganizationId } from './scope';

function ruleConfig(
  overrides: Partial<SpendAlertRuleConfig> & { kind: SpendAlertRuleConfig['kind'] }
): SpendAlertRuleConfig {
  return {
    enabled: true,
    thresholdMicrodollars: null,
    windowHours: null,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: false,
    ...overrides,
  };
}

const TEST_ORGANIZATION_UUID = '123e4567-e89b-12d3-a456-426614174000';

function testOrganizationUuid(suffix: number): string {
  return `${TEST_ORGANIZATION_UUID.slice(0, -3)}${String(suffix).padStart(3, '0')}`;
}

function modelUsage(userId: string, hoursAgo: number, cost: number) {
  return {
    kilo_user_id: userId,
    created_at: sql`date_trunc('hour', now(), 'UTC') - ${hoursAgo} * interval '1 hour'`,
    cost,
    input_tokens: 1,
    output_tokens: 1,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
  };
}

describe('spend alert scope keys', () => {
  it('round-trips each scope through its key', () => {
    expect(personalScopeKey('user-1')).toBe('user:user-1');
    expect(organizationScopeKey('org-1')).toBe('org:org-1');
    expect(parseSpendAlertScopeKey('user:user-1')).toEqual({ type: 'personal', userId: 'user-1' });
    expect(parseSpendAlertScopeKey('org:org-1')).toEqual({
      type: 'organization',
      organizationId: 'org-1',
    });
  });

  it('canonicalizes valid organization UUID casing in scope keys', () => {
    const canonical = TEST_ORGANIZATION_UUID;
    const uuid = canonical.toUpperCase();
    expect(isOrganizationId(uuid)).toBe(true);
    expect(isOrganizationId('org-1')).toBe(false);
    expect(canonicalOrganizationId(uuid)).toBe(canonical);
    expect(canonicalOrganizationId('org-1')).toBe('org-1');
    expect(organizationScopeKey(uuid)).toBe(`org:${canonical}`);
    expect(spendAlertScopeKey({ type: 'organization', organizationId: uuid })).toBe(
      `org:${canonical}`
    );
  });

  it('rejects a key that names neither scope', () => {
    expect(parseSpendAlertScopeKey('team:1')).toBeNull();
    expect(parseSpendAlertScopeKey('user:')).toBeNull();
    expect(parseSpendAlertScopeKey('')).toBeNull();
  });
});

describe('spend alert scope key backfill migration', () => {
  it('keeps the newest organization row, drops duplicates, and canonicalizes keys', async () => {
    const migrationPath = path.resolve(
      __dirname,
      '../../../../../packages/db/src/migrations/0551_canonicalize_spend_alert_scope_keys.sql'
    );
    const statements = fs
      .readFileSync(migrationPath, 'utf8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(statement => statement.length > 0);
    expect(statements).toHaveLength(2);

    const duplicatedOrganizationId = testOrganizationUuid(1);
    const legacyOrganizationId = testOrganizationUuid(2);
    const canonicalOrganizationIdValue = testOrganizationUuid(3);
    const personalUserId = 'spend-alert-migration-user';
    const canonicalKey = (organizationId: string) => `org:${organizationId.toLowerCase()}`;

    await db.transaction(async tx => {
      await tx.execute(
        sql.raw(
          'CREATE TEMP TABLE "spend_alert_settings" (LIKE public."spend_alert_settings" INCLUDING ALL) ON COMMIT DROP'
        )
      );
      await tx.insert(spend_alert_settings).values([
        {
          scope_key: canonicalKey(duplicatedOrganizationId),
          organization_id: duplicatedOrganizationId,
          enabled: false,
          updated_at: '2026-01-01T00:00:00.000Z',
        },
        {
          scope_key: `org:${duplicatedOrganizationId
            .split('')
            .map((char, index) => (index % 2 === 0 ? char.toUpperCase() : char))
            .join('')}`,
          organization_id: duplicatedOrganizationId,
          enabled: false,
          updated_at: '2026-02-01T00:00:00.000Z',
        },
        {
          scope_key: `org:${duplicatedOrganizationId.toUpperCase()}`,
          organization_id: duplicatedOrganizationId,
          enabled: true,
          updated_at: '2026-03-01T00:00:00.000Z',
        },
        {
          scope_key: `org:${legacyOrganizationId.toUpperCase()}`,
          organization_id: legacyOrganizationId,
          enabled: true,
          updated_at: '2026-01-15T00:00:00.000Z',
        },
        {
          scope_key: canonicalKey(canonicalOrganizationIdValue),
          organization_id: canonicalOrganizationIdValue,
          enabled: true,
          updated_at: '2026-01-20T00:00:00.000Z',
        },
        {
          scope_key: personalScopeKey(personalUserId),
          kilo_user_id: personalUserId,
          enabled: true,
          updated_at: '2026-01-10T00:00:00.000Z',
        },
      ]);

      for (const statement of statements) await tx.execute(sql.raw(statement));

      const rows = await tx
        .select({
          scopeKey: spend_alert_settings.scope_key,
          organizationId: spend_alert_settings.organization_id,
          kiloUserId: spend_alert_settings.kilo_user_id,
          enabled: spend_alert_settings.enabled,
        })
        .from(spend_alert_settings);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            scopeKey: canonicalKey(duplicatedOrganizationId),
            organizationId: duplicatedOrganizationId,
            kiloUserId: null,
            enabled: true,
          },
          {
            scopeKey: canonicalKey(legacyOrganizationId),
            organizationId: legacyOrganizationId,
            kiloUserId: null,
            enabled: true,
          },
          {
            scopeKey: canonicalKey(canonicalOrganizationIdValue),
            organizationId: canonicalOrganizationIdValue,
            kiloUserId: null,
            enabled: true,
          },
          {
            scopeKey: personalScopeKey(personalUserId),
            organizationId: null,
            kiloUserId: personalUserId,
            enabled: true,
          },
        ])
      );
      expect(rows).toHaveLength(4);

      for (const statement of statements) await tx.execute(sql.raw(statement));
      const rerunRows = await tx
        .select({ scopeKey: spend_alert_settings.scope_key })
        .from(spend_alert_settings);
      expect(rerunRows.map(row => row.scopeKey).sort()).toEqual(
        rows.map(row => row.scopeKey).sort()
      );
    });
  });
});

describe('spend alert push derivation', () => {
  it('reports effective push false for a viewer whose category is off, even though the rule asks for push', () => {
    const rule = ruleConfig({ kind: 'anomaly', pushEnabled: true });
    expect(effectivePushFor(true, rule)).toBe(true);
    expect(effectivePushFor(false, rule)).toBe(false);
    expect(effectivePushFor(true, ruleConfig({ kind: 'threshold', pushEnabled: false }))).toBe(
      false
    );
  });

  it('re-exports the shared effectivePushFor implementation', () => {
    expect(effectivePushFor).toBe(sharedEffectivePushFor);
  });
});

describe('readSpendAlertSettings', () => {
  beforeAll(async () => {
    // The raw model fixtures below must be in hours without rollup completion markers.
    await cleanupDbForTest();
  });

  it('returns the feature off with schema defaults for a scope that has never been saved', async () => {
    const user = await insertTestUser();

    const settings = await readSpendAlertSettings(db, { type: 'personal', userId: user.id });

    expect(settings.scopeKey).toBe(personalScopeKey(user.id));
    expect(settings.enabled).toBe(false);
    expect(settings.rules.map(rule => rule.kind)).toEqual(['threshold', 'anomaly']);
    for (const rule of settings.rules) {
      expect(rule.enabled).toBe(true);
      expect(rule.emailEnabled).toBe(true);
      expect(rule.pushEnabled).toBe(false);
      expect(rule.firing).toBe(false);
      expect(rule.thresholdMicrodollars).toBeNull();
      expect(rule.windowHours).toBeNull();
      expect(rule.multiplierBasisPoints).toBeNull();
    }
    expect(settings.spend).toEqual({
      spend24hMicrodollars: 0,
      spend7dMicrodollars: 0,
      baselineHourlyMicrodollars: null,
    });
  });

  it('shows rolling spend before the user has saved any rules', async () => {
    const user = await insertTestUser();
    await db
      .insert(microdollar_usage)
      .values([
        modelUsage(user.id, 0, 5),
        modelUsage(user.id, 48, 7),
        modelUsage(user.id, 192, 20),
      ]);

    const settings = await readSpendAlertSettings(db, { type: 'personal', userId: user.id });

    expect(settings.enabled).toBe(false);
    expect(settings.spend).toEqual({
      spend24hMicrodollars: 5,
      spend7dMicrodollars: 12,
      baselineHourlyMicrodollars: null,
    });
  });

  it('requires 24 complete hours within 14 days for the p95 baseline', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    await db.transaction(async tx => {
      await tx
        .insert(microdollar_usage)
        .values([
          ...Array.from({ length: 23 }, (_, i) => modelUsage(user.id, i + 1, (i + 1) * 100)),
          modelUsage(user.id, 0, 9_999_999),
          modelUsage(user.id, 20 * 24, 5_000_000),
        ]);
      const few = await readSpendAlertSettings(tx, scope);
      expect(few.spend.baselineHourlyMicrodollars).toBeNull();

      await tx.insert(microdollar_usage).values(modelUsage(user.id, 24, 2_400));
      const enough = await readSpendAlertSettings(tx, scope);
      expect(enough.spend.baselineHourlyMicrodollars).toBe(2_285);
    });
  });

  it('hydrates populated rule state and defaults rules without a state row', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: [
        ruleConfig({ kind: 'threshold', thresholdMicrodollars: 5_000_000, windowHours: 24 }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ],
    });

    const [settingsRow] = await db
      .select({ id: spend_alert_settings.id })
      .from(spend_alert_settings)
      .where(eq(spend_alert_settings.scope_key, personalScopeKey(user.id)));
    const [thresholdRule] = await db
      .select({ id: spend_alert_rules.id })
      .from(spend_alert_rules)
      .where(
        and(
          eq(spend_alert_rules.settings_id, settingsRow.id),
          eq(spend_alert_rules.kind, 'threshold')
        )
      );
    await db.insert(spend_alert_rule_state).values({
      rule_id: thresholdRule.id,
      firing: true,
      condition_started_at: '2026-01-02T03:04:05.000Z',
      last_value_microdollars: 6_000_000,
    });

    const settings = await readSpendAlertSettings(db, scope);

    expect(settings.enabled).toBe(true);
    expect(settings.rules[0]).toMatchObject({
      kind: 'threshold',
      firing: true,
      lastValueMicrodollars: 6_000_000,
    });
    expect(settings.rules[0].conditionStartedAt).not.toBeNull();
    expect(settings.rules[1]).toMatchObject({
      kind: 'anomaly',
      firing: false,
      conditionStartedAt: null,
      lastValueMicrodollars: null,
    });
  });

  it('reads settings, rules, and rule state in a single metadata query', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: [
        ruleConfig({ kind: 'threshold', thresholdMicrodollars: 5_000_000, windowHours: 24 }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ],
    });

    const queryText = (query: unknown): string => {
      if (typeof query === 'string') return query;
      if (query !== null && typeof query === 'object' && 'text' in query) {
        const text = (query as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      }
      return '';
    };

    const { Client, Pool } = await import('@kilocode/web-shared/lib/drizzle');
    const clientQuerySpy = jest.spyOn(Client.prototype, 'query');
    const poolQuerySpy = jest.spyOn(Pool.prototype, 'query');
    let settings!: Awaited<ReturnType<typeof readSpendAlertSettings>>;
    let metadataQueries: string[] = [];
    try {
      settings = await readSpendAlertSettings(db, scope);
      const queries = [...clientQuerySpy.mock.calls, ...poolQuerySpy.mock.calls];
      metadataQueries = queries
        .map(call => queryText(call[0]))
        .filter(text => /spend_alert_(?:settings|rules|rule_state)/.test(text));
    } finally {
      clientQuerySpy.mockRestore();
      poolQuerySpy.mockRestore();
    }

    expect(metadataQueries).toHaveLength(1);
    expect(metadataQueries[0]).toMatch(/spend_alert_rules/);
    expect(metadataQueries[0]).toMatch(/spend_alert_rule_state/);
    expect(settings.rules.map(rule => rule.kind)).toEqual(['threshold', 'anomaly']);
  });
});

describe('saveSpendAlertSettings', () => {
  it('persists the settings and both rules without touching notification preferences', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    const pushRules = [
      ruleConfig({
        kind: 'threshold',
        thresholdMicrodollars: 5_000_000,
        windowHours: 24,
        pushEnabled: true,
      }),
      ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
    ];

    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: pushRules,
    });

    const stored = await readSpendAlertSettings(db, scope);
    expect(stored.enabled).toBe(true);
    expect(stored.rules).toEqual([
      { ...pushRules[0], firing: false, conditionStartedAt: null, lastValueMicrodollars: null },
      { ...pushRules[1], firing: false, conditionStartedAt: null, lastValueMicrodollars: null },
    ]);

    // Neither turning push on nor turning it off may create or mutate the
    // viewer-global notification preference.
    const before = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(before).toEqual([]);

    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: [
        ruleConfig({ kind: 'threshold', thresholdMicrodollars: 5_000_000, windowHours: 24 }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ],
    });

    const after = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(after).toEqual([]);
  });

  it('does not override a viewer’s explicit global opt-out when a save turns push on', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;

    await db
      .insert(user_notification_preferences)
      .values({ user_id: user.id, spend_alerts_enabled: false })
      .onConflictDoUpdate({
        target: user_notification_preferences.user_id,
        set: { spend_alerts_enabled: false },
      });

    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: [
        ruleConfig({
          kind: 'threshold',
          thresholdMicrodollars: 5_000_000,
          windowHours: 24,
          pushEnabled: true,
        }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ],
    });

    const [preference] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(preference?.enabled).toBe(false);
  });

  it('keeps per-scope push transitions independent across scopes', async () => {
    const user = await insertTestUser();
    const personalScope = { type: 'personal', userId: user.id } as const;
    const organizationsCreated: string[] = [];
    const pushOn = [
      ruleConfig({
        kind: 'threshold',
        thresholdMicrodollars: 5_000_000,
        windowHours: 24,
        pushEnabled: true,
      }),
      ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
    ];
    const pushOff = [
      ruleConfig({ kind: 'threshold', thresholdMicrodollars: 5_000_000, windowHours: 24 }),
      ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
    ];

    try {
      const organization = await createOrganization('Spend alert push scope org', user.id);
      organizationsCreated.push(organization.id);
      const organizationScope = {
        type: 'organization',
        organizationId: organization.id,
      } as const;

      // Global preference stays enabled even when one scope turns push off.
      await db
        .insert(user_notification_preferences)
        .values({ user_id: user.id, spend_alerts_enabled: true })
        .onConflictDoUpdate({
          target: user_notification_preferences.user_id,
          set: { spend_alerts_enabled: true },
        });
      await saveSpendAlertSettings(db, personalScope, { enabled: true, rules: pushOn });
      await saveSpendAlertSettings(db, organizationScope, { enabled: true, rules: pushOff });
      const [afterOrgOff] = await db
        .select({ enabled: user_notification_preferences.spend_alerts_enabled })
        .from(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, user.id));
      expect(afterOrgOff?.enabled).toBe(true);

      // Turning push off in the personal scope also leaves the global
      // preference alone.
      await saveSpendAlertSettings(db, personalScope, { enabled: true, rules: pushOff });
      const [afterPersonalOff] = await db
        .select({ enabled: user_notification_preferences.spend_alerts_enabled })
        .from(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, user.id));
      expect(afterPersonalOff?.enabled).toBe(true);
    } finally {
      if (organizationsCreated.length > 0) {
        await db.delete(organizations).where(inArray(organizations.id, organizationsCreated));
      }
    }
  });

  it('leaves the caller’s own category alone when a save does not change the push choice', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    const pushRules = [
      ruleConfig({
        kind: 'threshold',
        thresholdMicrodollars: 5_000_000,
        windowHours: 24,
        pushEnabled: true,
      }),
      ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
    ];

    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: pushRules,
    });

    // The mobile Notifications screen turns this viewer's spend-alert
    // category off.
    await db
      .insert(user_notification_preferences)
      .values({ user_id: user.id, spend_alerts_enabled: false })
      .onConflictDoUpdate({
        target: user_notification_preferences.user_id,
        set: { spend_alerts_enabled: false },
      });

    // An unrelated spend-view save — editing the threshold — re-sends the
    // stored rule, push included, without changing any channel choice.
    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: [
        ruleConfig({
          kind: 'threshold',
          thresholdMicrodollars: 9_000_000,
          windowHours: 24,
          pushEnabled: true,
        }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ],
    });

    const [preference] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(preference?.enabled).toBe(false);
  });

  it('stores one canonical row when organization UUID casing varies', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-casing-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert casing', owner.id);
    try {
      const rules = [
        ruleConfig({ kind: 'threshold', thresholdMicrodollars: 5_000_000, windowHours: 24 }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ];
      const canonical = organization.id.toLowerCase();
      const mixedCase = organization.id
        .split('')
        .map((char, index) => (index % 2 === 0 ? char.toUpperCase() : char.toLowerCase()))
        .join('');

      for (const organizationId of [organization.id.toUpperCase(), canonical, mixedCase]) {
        await saveSpendAlertSettings(
          db,
          { type: 'organization', organizationId },
          {
            enabled: true,
            rules,
          }
        );
      }

      const rows = await db
        .select({
          scopeKey: spend_alert_settings.scope_key,
          organizationId: spend_alert_settings.organization_id,
        })
        .from(spend_alert_settings)
        .where(eq(spend_alert_settings.organization_id, organization.id));
      expect(rows).toEqual([{ scopeKey: `org:${canonical}`, organizationId: canonical }]);

      const stored = await readSpendAlertSettings(db, {
        type: 'organization',
        organizationId: mixedCase,
      });
      expect(stored.scopeKey).toBe(`org:${canonical}`);
      expect(stored.enabled).toBe(true);
    } finally {
      await db.delete(organizations).where(eq(organizations.id, organization.id));
    }
  });

  it('is idempotent when replayed', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    const rules = [
      ruleConfig({ kind: 'threshold', thresholdMicrodollars: 2_000_000, windowHours: 168 }),
      ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 150 }),
    ];

    await saveSpendAlertSettings(db, scope, { enabled: true, rules });
    await saveSpendAlertSettings(db, scope, { enabled: true, rules });

    const stored = await readSpendAlertSettings(db, scope);
    expect(stored.rules.filter(rule => rule.kind === 'threshold')).toHaveLength(1);
    expect(stored.rules.filter(rule => rule.kind === 'anomaly')).toHaveLength(1);
  });
});

describe('authorizedBillingContacts', () => {
  const createdOrganizationIds: string[] = [];

  afterAll(async () => {
    if (createdOrganizationIds.length > 0) {
      // spend_alert_settings.organization_id cascades from the organization.
      await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
    }
  });

  it('resolves the owner and billing managers of the one scope, excluding an admin and a member', async () => {
    const owner = await insertTestUser({ google_user_email: `sa-owner-${Date.now()}@example.com` });
    const billingManager = await insertTestUser({
      google_user_email: `sa-billing-${Date.now()}@example.com`,
    });
    const admin = await insertTestUser({
      google_user_email: `sa-admin-${Date.now()}@example.com`,
    });
    const member = await insertTestUser({
      google_user_email: `sa-member-${Date.now()}@example.com`,
    });
    const otherOwner = await insertTestUser({
      google_user_email: `sa-other-owner-${Date.now()}@example.com`,
    });

    const organization = await createOrganization('Spend alert recipients', owner.id);
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organization.id, admin.id, 'admin');
    await addUserToOrganization(organization.id, member.id, 'member');
    const otherOrganization = await createOrganization('Spend alert other org', otherOwner.id);
    createdOrganizationIds.push(otherOrganization.id);

    const contacts = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: organization.id,
    });

    // The owner is the organization's creator (membership role `owner`); the
    // billing_manager is a recipient by role. An admin holds billing authority
    // but has no billing duty, so it does not receive the alert.
    expect(new Set(contacts.userIds)).toEqual(new Set([owner.id, billingManager.id]));
    expect(new Set(contacts.emails)).toEqual(
      new Set([owner.google_user_email, billingManager.google_user_email])
    );
    expect(contacts.userIds).not.toContain(admin.id);
    expect(contacts.userIds).not.toContain(member.id);
    expect(contacts.userIds).not.toContain(otherOwner.id);
  });

  it('includes the owner whose membership role is member', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-owner-member-${Date.now()}@example.com`,
    });

    // The organization's creator without an owner membership row, added later
    // as a plain member: the owner is resolved from created_by_kilo_user_id.
    const organization = await createOrganization('Spend alert member owner', owner.id, false);
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, owner.id, 'member');

    const contacts = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: organization.id,
    });

    expect(contacts).toEqual({ userIds: [owner.id], emails: [owner.google_user_email] });
  });

  it('stops delivering to the creator whose membership was removed', async () => {
    const creator = await insertTestUser({
      google_user_email: `sa-owner-removed-${Date.now()}@example.com`,
    });
    const billingManager = await insertTestUser({
      google_user_email: `sa-removed-billing-${Date.now()}@example.com`,
    });

    const organization = await createOrganization('Spend alert removed owner', creator.id, false);
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    // The creator held access and lost it. The organization keeps their id in
    // `created_by_kilo_user_id`, so resolution must follow the membership row
    // or the removed creator keeps receiving the organization's spend.
    await addUserToOrganization(organization.id, creator.id, 'owner');
    await removeUserFromOrganization(organization.id, creator.id);

    const contacts = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: organization.id,
    });

    expect(contacts.userIds).not.toContain(creator.id);
    expect(contacts.emails).not.toContain(creator.google_user_email);
    expect(new Set(contacts.userIds)).toEqual(new Set([billingManager.id]));
  });

  it('includes a co-owner whose membership role is owner, not only the creator', async () => {
    const creator = await insertTestUser({
      google_user_email: `sa-creator-${Date.now()}@example.com`,
    });
    const coOwner = await insertTestUser({
      google_user_email: `sa-co-owner-${Date.now()}@example.com`,
    });

    // The creator holds no membership row, so they no longer receive the alert;
    // the co-owner holds the `owner` role and does.
    const organization = await createOrganization('Spend alert co-owner', creator.id, false);
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, coOwner.id, 'owner');

    const contacts = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: organization.id,
    });

    expect(new Set(contacts.userIds)).toEqual(new Set([coOwner.id]));
    expect(contacts.userIds).not.toContain(creator.id);
  });

  it('includes the owner membership role of an organization with no creator', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-sponsored-owner-${Date.now()}@example.com`,
    });

    // An OSS-sponsored organization: created_by_kilo_user_id is null and the
    // sponsor is added with the `owner` membership role
    // (routers/admin/oss-sponsorship-router.ts).
    const organization = await createOrganization('Spend alert sponsored owner');
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, owner.id, 'owner');

    const contacts = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: organization.id,
    });

    expect(contacts).toEqual({ userIds: [owner.id], emails: [owner.google_user_email] });
  });

  it('never duplicates the owner who is also a billing_manager', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-owner-billing-${Date.now()}@example.com`,
    });

    const organization = await createOrganization('Spend alert owner billing', owner.id, false);
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, owner.id, 'billing_manager');

    const contacts = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: organization.id,
    });

    expect(contacts.userIds).toEqual([owner.id]);
    expect(contacts.emails).toEqual([owner.google_user_email]);
  });

  it('resolves the owner alone for a personal scope', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-personal-${Date.now()}@example.com`,
    });

    const contacts = await authorizedBillingContacts(db, { type: 'personal', userId: owner.id });

    expect(contacts).toEqual({ userIds: [owner.id], emails: [owner.google_user_email] });
  });

  it('resolves contacts for an uppercase organization id', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-uppercase-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert uppercase', owner.id);
    createdOrganizationIds.push(organization.id);
    const uppercaseId = organization.id.toUpperCase();

    const single = await authorizedBillingContacts(db, {
      type: 'organization',
      organizationId: uppercaseId,
    });
    expect(single).toEqual({ userIds: [owner.id], emails: [owner.google_user_email] });

    const batch = await authorizedBillingContactsForOrganizations(db, [uppercaseId]);
    expect(batch.get(organization.id)).toEqual({
      userIds: [owner.id],
      emails: [owner.google_user_email],
    });
  });

  it('resolves authorized contacts for a batch of organizations without cross-organization leakage', async () => {
    const ownerA = await insertTestUser({
      google_user_email: `sa-batch-owner-a-${Date.now()}@example.com`,
    });
    const billingA = await insertTestUser({
      google_user_email: `sa-batch-billing-a-${Date.now()}@example.com`,
    });
    const ownerB = await insertTestUser({
      google_user_email: `sa-batch-owner-b-${Date.now()}@example.com`,
    });
    const organizationA = await createOrganization('Spend alert batch contacts A', ownerA.id);
    const organizationB = await createOrganization('Spend alert batch contacts B', ownerB.id);
    createdOrganizationIds.push(organizationA.id, organizationB.id);
    await addUserToOrganization(organizationA.id, billingA.id, 'billing_manager');

    const contacts = await authorizedBillingContactsForOrganizations(db, [
      organizationA.id,
      organizationB.id,
      organizationA.id,
      'not-a-uuid',
    ]);

    expect(contacts.get(organizationA.id)?.userIds.sort()).toEqual([ownerA.id, billingA.id].sort());
    expect(contacts.get(organizationA.id)?.emails.sort()).toEqual(
      [ownerA.google_user_email, billingA.google_user_email].sort()
    );
    expect(contacts.get(organizationB.id)).toEqual({
      userIds: [ownerB.id],
      emails: [ownerB.google_user_email],
    });
    expect(contacts.get('not-a-uuid')).toEqual({ userIds: [], emails: [] });
  });
});
