import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  microdollar_usage,
  organizations,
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
  derivePushCategoryEnabled,
  effectivePushFor,
  organizationScopeKey,
  parseSpendAlertScopeKey,
  personalScopeKey,
  pushCategoryChanges,
  readSpendAlertSettings,
  saveSpendAlertSettings,
  type SpendAlertRuleConfig,
} from './settings';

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

  it('rejects a key that names neither scope', () => {
    expect(parseSpendAlertScopeKey('team:1')).toBeNull();
    expect(parseSpendAlertScopeKey('user:')).toBeNull();
    expect(parseSpendAlertScopeKey('')).toBeNull();
  });
});

describe('spend alert push derivation', () => {
  it('enables the category when any enabled rule asks for push', () => {
    expect(
      derivePushCategoryEnabled([
        ruleConfig({ kind: 'threshold', pushEnabled: false }),
        ruleConfig({ kind: 'anomaly', pushEnabled: true }),
      ])
    ).toBe(true);
  });

  it('leaves the category off when no enabled rule asks for push', () => {
    expect(
      derivePushCategoryEnabled([
        ruleConfig({ kind: 'threshold', pushEnabled: false }),
        ruleConfig({ kind: 'anomaly', pushEnabled: false }),
      ])
    ).toBe(false);
    expect(
      derivePushCategoryEnabled([
        ruleConfig({ kind: 'threshold', enabled: false, pushEnabled: true }),
        ruleConfig({ kind: 'anomaly', pushEnabled: false }),
      ])
    ).toBe(false);
  });

  it('reports effective push false for a viewer whose category is off, even though the rule asks for push', () => {
    const rule = ruleConfig({ kind: 'anomaly', pushEnabled: true });
    expect(effectivePushFor(true, rule)).toBe(true);
    expect(effectivePushFor(false, rule)).toBe(false);
    expect(effectivePushFor(true, ruleConfig({ kind: 'threshold', pushEnabled: false }))).toBe(
      false
    );
  });
});

describe('spend alert push category agreement', () => {
  const pushOn = ruleConfig({ kind: 'threshold', pushEnabled: true });
  const pushOff = ruleConfig({ kind: 'threshold', pushEnabled: false });
  const other = ruleConfig({ kind: 'anomaly' });

  it('reports a change only for the save that moves the channel choice', () => {
    // Turning a push channel on, or the last one off, moves the agreement.
    expect(pushCategoryChanges([], [pushOn, other])).toBe(true);
    expect(pushCategoryChanges([pushOn, other], [pushOff, other])).toBe(true);
    // Re-sending the stored channel choices does not.
    expect(pushCategoryChanges([pushOn, other], [pushOn, other])).toBe(false);
    expect(pushCategoryChanges([pushOff, other], [pushOff, other])).toBe(false);
    // A push rule that is switched off was not a push channel either way.
    expect(pushCategoryChanges([{ ...pushOn, enabled: false }, other], [pushOn, other])).toBe(true);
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
});

describe('saveSpendAlertSettings', () => {
  it('persists the settings and both rules, and agrees the caller category with the push choice', async () => {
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
      viewerUserId: user.id,
    });

    const stored = await readSpendAlertSettings(db, scope);
    expect(stored.enabled).toBe(true);
    expect(stored.rules).toEqual([
      { ...pushRules[0], firing: false, conditionStartedAt: null, lastValueMicrodollars: null },
      { ...pushRules[1], firing: false, conditionStartedAt: null, lastValueMicrodollars: null },
    ]);

    const [preference] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(preference?.enabled).toBe(true);

    // Turning push off everywhere turns the caller's own category back off.
    await saveSpendAlertSettings(db, scope, {
      enabled: true,
      rules: [
        ruleConfig({ kind: 'threshold', thresholdMicrodollars: 5_000_000, windowHours: 24 }),
        ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 300 }),
      ],
      viewerUserId: user.id,
    });

    const [afterPushOff] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(afterPushOff?.enabled).toBe(false);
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
      viewerUserId: user.id,
    });

    // The exact control the owner request adds: the mobile Notifications screen
    // turns this viewer's spend-alert category off.
    await db
      .update(user_notification_preferences)
      .set({ spend_alerts_enabled: false })
      .where(eq(user_notification_preferences.user_id, user.id));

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
      viewerUserId: user.id,
    });

    const [preference] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(preference?.enabled).toBe(false);
  });

  it('enables the caller’s category when the save turns a push channel on', async () => {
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
      viewerUserId: user.id,
    });

    const [preference] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, user.id));
    expect(preference?.enabled).toBe(true);
  });

  it('is idempotent when replayed', async () => {
    const user = await insertTestUser();
    const scope = { type: 'personal', userId: user.id } as const;
    const rules = [
      ruleConfig({ kind: 'threshold', thresholdMicrodollars: 2_000_000, windowHours: 168 }),
      ruleConfig({ kind: 'anomaly', multiplierBasisPoints: 150 }),
    ];

    await saveSpendAlertSettings(db, scope, { enabled: true, rules, viewerUserId: user.id });
    await saveSpendAlertSettings(db, scope, { enabled: true, rules, viewerUserId: user.id });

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
});
