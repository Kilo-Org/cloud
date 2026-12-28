import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { and, eq, inArray, or } from 'drizzle-orm';
import {
  credit_transactions,
  kilocode_users,
  maintenance_windows,
  organization_audit_logs,
  organization_memberships,
  organizations,
  usage_daily,
  type User,
} from '@kilocode/db/schema';
import { Client, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertUsageDaily, type UsageDailyFixture } from '@/tests/helpers/usage-daily.helper';
import { invalidateAutocompleteNovemberUsageCache } from './autocomplete-november-usage';
import { generateUserNotifications, passesLegacyExtensionGate } from './notifications';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

describe('passesLegacyExtensionGate', () => {
  test('always shows notifications not gated to the legacy extension', () => {
    expect(passesLegacyExtensionGate({}, false)).toBe(true);
    expect(passesLegacyExtensionGate({}, true)).toBe(true);
    expect(passesLegacyExtensionGate({ showOnlyOnLegacyExtension: false }, false)).toBe(true);
  });

  test('shows legacy-gated notifications only to the legacy extension', () => {
    expect(passesLegacyExtensionGate({ showOnlyOnLegacyExtension: true }, true)).toBe(true);
    expect(passesLegacyExtensionGate({ showOnlyOnLegacyExtension: true }, false)).toBe(false);
  });
});

describe('autocomplete removal notification', () => {
  const NOTIFICATION_ID = 'autocomplete-removed-dec-2026';
  let user: User;
  const userNumericIds: number[] = [];

  async function notificationIds(): Promise<string[]> {
    const notifications = await generateUserNotifications(user);
    return notifications.map(n => n.id);
  }

  async function insertUsage(overrides: Partial<UsageDailyFixture> = {}) {
    await insertUsageDaily({
      day: '2026-11-15',
      userNumericId: user.user_numeric_id,
      feature: 'autocomplete',
      model: 'codestral-2508',
      ...overrides,
    });
  }

  // The usage existence check queries `readDb` directly; tell it apart from other readers by its
  // selected column and record how many times it runs.
  const isUsageSelect = (fields: unknown) =>
    typeof fields === 'object' &&
    fields !== null &&
    'day' in fields &&
    fields.day === usage_daily.day;

  type UsageQuerySpy = { selects: unknown[]; transactions: number };

  function spyOnUsageSelect(failWith?: Error): UsageQuerySpy {
    const spy: UsageQuerySpy = { selects: [], transactions: 0 };
    const originalSelect = readDb.select.bind(readDb);
    const originalTransaction = readDb.transaction.bind(readDb);
    jest.spyOn(readDb, 'select').mockImplementation(((fields?: unknown) => {
      if (isUsageSelect(fields)) {
        spy.selects.push(fields);
        if (failWith) throw failWith;
      }
      return originalSelect(fields as Parameters<typeof readDb.select>[0]);
    }) as typeof readDb.select);
    jest.spyOn(readDb, 'transaction').mockImplementation(((
      run: Parameters<typeof readDb.transaction>[0],
      config?: Parameters<typeof readDb.transaction>[1]
    ) => {
      spy.transactions += 1;
      return originalTransaction(run, config);
    }) as typeof readDb.transaction);
    return spy;
  }

  function useFakeDate(now: string) {
    jest.useFakeTimers({
      now: new Date(now),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  }

  beforeEach(async () => {
    jest.resetAllMocks();
    useFakeDate('2026-12-01T12:00:00Z');
    user = await insertTestUser();
    userNumericIds.push(user.user_numeric_id);
  });

  afterEach(async () => {
    for (const id of userNumericIds) invalidateAutocompleteNovemberUsageCache(id);
    jest.useRealTimers();
    jest.restoreAllMocks();
    await db.delete(usage_daily).where(inArray(usage_daily.user_numeric_id, userNumericIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.user_numeric_id, userNumericIds));
    userNumericIds.length = 0;
  });

  test('shows the notification after a successful autocomplete request in November', async () => {
    await insertUsage();

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);
  });

  test('counts autocomplete usage regardless of model', async () => {
    await insertUsage({ model: 'some-future-autocomplete-model' });

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);
  });

  test('shows the notification when some of the requests failed', async () => {
    await insertUsage({ requestCount: 3, errorCount: 2 });

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);
  });

  test('queries usage directly through readDb.select and caches repeated polls', async () => {
    await insertUsage();
    const spy = spyOnUsageSelect();

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);
    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);

    expect(spy.selects).toHaveLength(1);
    expect(spy.transactions).toBe(0);
  });

  test('hides the notification when there is no usage', async () => {
    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);
  });

  test.each([
    ['another feature', { feature: 'vscode-extension' }],
    ['unattributed usage', { feature: null }],
    ['only failed requests', { requestCount: 2, errorCount: 2 }],
    ['a December day', { day: '2026-12-01' }],
    ['an October day', { day: '2026-10-31' }],
  ])('ignores %s', async (_name, overrides) => {
    await insertUsage(overrides);

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);
  });

  test('ignores autocomplete usage by other users', async () => {
    const other = await insertTestUser();
    userNumericIds.push(other.user_numeric_id);
    await insertUsage({ userNumericId: other.user_numeric_id });

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);
  });

  test('returns no notification and does not throw when the database fails', async () => {
    const spy = spyOnUsageSelect(new Error('db down'));

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);
    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);

    expect(spy.selects).toHaveLength(2);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'autocomplete_removed_notification' },
    });
  });

  test('does not query the database once the notification has expired', async () => {
    useFakeDate('2027-01-15T00:00:00Z');
    await insertUsage();
    const spy = spyOnUsageSelect();

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);

    expect(spy.selects).toHaveLength(0);
  });
});

describe('maintenance window notifications', () => {
  test('surfaces active windows to extension and CLI clients', async () => {
    const user = await insertTestUser();
    const now = Date.now();
    const endsAt = new Date(now + 60 * 60 * 1000).toISOString();
    const [window] = await db
      .insert(maintenance_windows)
      .values({
        title: 'Database upgrade',
        body: 'Expect brief interruptions.',
        affected_services: ['Web app', 'Cloud Agents'],
        starts_at: new Date(now - 60 * 60 * 1000).toISOString(),
        ends_at: endsAt,
        audience: 'all',
        status: 'scheduled',
        created_by: user.id,
      })
      .returning();

    try {
      const notifications = await generateUserNotifications(user);
      const maintenance = notifications.find(
        notification => notification.id === `maintenance-${window.id}`
      );

      expect(maintenance).toMatchObject({
        title: 'Maintenance in progress: Database upgrade',
        expiresAt: endsAt,
        showIn: ['extension', 'cli'],
      });
      expect(maintenance?.message).toContain('Web app, Cloud Agents');
      expect(maintenance?.message).toContain('Expect brief interruptions.');
    } finally {
      await db.delete(maintenance_windows).where(eq(maintenance_windows.id, window.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });

  test('surfaces upcoming windows once their lead time opens', async () => {
    const user = await insertTestUser();
    const now = Date.now();
    const [window] = await db
      .insert(maintenance_windows)
      .values({
        title: 'Planned upgrade',
        body: '',
        affected_services: ['Web app'],
        starts_at: new Date(now + 48 * 60 * 60 * 1000).toISOString(),
        ends_at: new Date(now + 50 * 60 * 60 * 1000).toISOString(),
        notice_lead_hours: 72,
        audience: 'all',
        status: 'scheduled',
        created_by: user.id,
      })
      .returning();

    try {
      const notifications = await generateUserNotifications(user);
      expect(
        notifications.find(notification => notification.id === `maintenance-${window.id}`)
      ).toMatchObject({ title: 'Scheduled maintenance: Planned upgrade' });
    } finally {
      await db.delete(maintenance_windows).where(eq(maintenance_windows.id, window.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });

  test('omits windows that already ended', async () => {
    const user = await insertTestUser();
    const now = Date.now();
    const [window] = await db
      .insert(maintenance_windows)
      .values({
        title: 'Past upgrade',
        body: '',
        affected_services: ['Web app'],
        starts_at: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
        ends_at: new Date(now - 60 * 60 * 1000).toISOString(),
        audience: 'all',
        status: 'scheduled',
        created_by: user.id,
      })
      .returning();

    try {
      const notifications = await generateUserNotifications(user);
      expect(notifications.map(notification => notification.id)).not.toContain(
        `maintenance-${window.id}`
      );
    } finally {
      await db.delete(maintenance_windows).where(eq(maintenance_windows.id, window.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });
});

describe('notification query budget', () => {
  function useFakeDate(now: string) {
    jest.useFakeTimers({
      now: new Date(now),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  }

  async function measureGenerator(user: User) {
    const querySpy = jest.spyOn(Client.prototype, 'query');
    try {
      querySpy.mockClear();
      const notifications = await generateUserNotifications(user);
      return { notifications, queryCount: querySpy.mock.calls.length };
    } finally {
      querySpy.mockRestore();
    }
  }

  async function insertTransaction(values: {
    userId: string;
    organizationId?: string | null;
    isFree?: boolean;
  }) {
    await db.insert(credit_transactions).values({
      kilo_user_id: values.userId,
      amount_microdollars: 5_000_000,
      is_free: values.isFree ?? false,
      organization_id: values.organizationId ?? null,
    });
  }

  async function cleanup(userIds: string[], organizationIds: string[], windowIds: string[] = []) {
    if (windowIds.length > 0) {
      await db.delete(maintenance_windows).where(inArray(maintenance_windows.id, windowIds));
    }
    if (userIds.length > 0 || organizationIds.length > 0) {
      await db
        .delete(credit_transactions)
        .where(
          or(
            userIds.length > 0 ? inArray(credit_transactions.kilo_user_id, userIds) : undefined,
            organizationIds.length > 0
              ? inArray(credit_transactions.organization_id, organizationIds)
              : undefined
          )
        );
    }
    if (organizationIds.length > 0) {
      await db
        .delete(organization_audit_logs)
        .where(inArray(organization_audit_logs.organization_id, organizationIds));
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.organization_id, organizationIds));
      await db
        .update(organizations)
        .set({ parent_organization_id: null })
        .where(inArray(organizations.parent_organization_id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
    if (userIds.length > 0) {
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
    }
  }

  test('bounds notification reads across unpaid organizations', async () => {
    const userIds: string[] = [];
    const organizationIds: string[] = [];
    const windowIds: string[] = [];
    useFakeDate('2027-01-16T12:00:00Z');
    try {
      const user = await insertTestUser({ total_microdollars_acquired: 10_000_000 });
      userIds.push(user.id);
      const other = await insertTestUser({ total_microdollars_acquired: 10_000_000 });
      userIds.push(other.id);

      const parent = await createTestOrganization('Notif Parent', other.id, 0);
      organizationIds.push(parent.id);
      await db
        .update(organizations)
        .set({ plan: 'enterprise' })
        .where(eq(organizations.id, parent.id));

      const direct = [];
      for (let index = 0; index < 4; index += 1) {
        const organization = await createTestOrganization(`Notif Direct ${index}`, user.id, 0);
        organizationIds.push(organization.id);
        direct.push(organization);
        await db
          .update(organizations)
          .set({ plan: 'teams' })
          .where(eq(organizations.id, organization.id));
      }
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, direct[0].id));
      for (const organization of [direct[1], direct[3]]) {
        await db
          .update(organization_memberships)
          .set({ role: 'member' })
          .where(
            and(
              eq(organization_memberships.organization_id, organization.id),
              eq(organization_memberships.kilo_user_id, user.id)
            )
          );
      }

      const deleted = await createTestOrganization('Notif Deleted', user.id, 0);
      organizationIds.push(deleted.id);
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString(), plan: 'teams' })
        .where(eq(organizations.id, deleted.id));
      const unrelated = await createTestOrganization('Notif Unrelated', other.id, 0);
      organizationIds.push(unrelated.id);

      await insertTransaction({ userId: user.id });
      await insertTransaction({ userId: other.id, organizationId: deleted.id });
      await insertTransaction({ userId: other.id, organizationId: unrelated.id });
      await insertTransaction({ userId: user.id, organizationId: direct[2].id, isFree: true });

      const now = Date.now();
      const [window] = await db
        .insert(maintenance_windows)
        .values({
          title: 'Enterprise upgrade',
          body: '',
          affected_services: ['Web app'],
          starts_at: new Date(now - 60 * 60 * 1000).toISOString(),
          ends_at: new Date(now + 60 * 60 * 1000).toISOString(),
          audience: 'enterprise',
          status: 'scheduled',
          created_by: user.id,
        })
        .returning();
      windowIds.push(window.id);

      const { notifications, queryCount } = await measureGenerator(user);
      const ids = notifications.map(notification => notification.id);
      expect(queryCount).toBe(3);
      expect(ids).toContain('auto-top-up-dec-19');
      expect(ids).toContain('auto-top-up-orgs-march-10');
      expect(ids).toContain(`maintenance-${window.id}`);
      expect(ids).not.toContain('low-credit-warning');
      expect(ids).not.toContain('teams-free-trial-oct-17');

      const member = await insertTestUser({ total_microdollars_acquired: 10_000_000 });
      userIds.push(member.id);
      await db.insert(organization_memberships).values({
        organization_id: direct[3].id,
        kilo_user_id: member.id,
        role: 'member',
      });
      await insertTransaction({ userId: member.id });
      const memberNotifications = await generateUserNotifications(member);
      const memberIds = memberNotifications.map(notification => notification.id);
      expect(memberIds).toContain('auto-top-up-dec-19');
      expect(memberIds).not.toContain('auto-top-up-orgs-march-10');

      const freeOnly = await insertTestUser({ total_microdollars_acquired: 10_000_000 });
      userIds.push(freeOnly.id);
      await db.insert(organization_memberships).values({
        organization_id: direct[3].id,
        kilo_user_id: freeOnly.id,
        role: 'member',
      });
      await insertTransaction({ userId: freeOnly.id, isFree: true });
      const freeOnlyNotifications = await generateUserNotifications(freeOnly);
      expect(freeOnlyNotifications.map(notification => notification.id)).not.toContain(
        'auto-top-up-dec-19'
      );

      await insertTransaction({ userId: other.id, organizationId: direct[1].id });
      const afterPayment = await generateUserNotifications(user);
      expect(afterPayment.map(notification => notification.id)).not.toContain('auto-top-up-dec-19');
    } finally {
      jest.useRealTimers();
      await cleanup(userIds, organizationIds, windowIds);
    }
  });

  test('skips the payment summary when the first top-up bonus is disabled', async () => {
    const userIds: string[] = [];
    const organizationIds: string[] = [];
    useFakeDate('2027-01-16T12:00:00Z');
    try {
      const user = await insertTestUser({
        id: `oauth/notif-low-${Math.random()}`,
        total_microdollars_acquired: 1_000_000,
      });
      userIds.push(user.id);

      const { notifications, queryCount } = await measureGenerator(user);
      const lowCredit = notifications.find(
        notification => notification.id === 'low-credit-warning'
      );
      expect(queryCount).toBe(3);
      expect(lowCredit).toMatchObject({
        title: 'Low Credit Balance',
        message:
          'Your credit balance is low. Add credits to continue using the service without interruption.',
        action: { actionText: 'Add Credits' },
      });
      expect(lowCredit?.message).not.toContain('extra on your first purchase');
      expect(lowCredit?.action?.actionText).not.toContain('Free');

      const atBoundary = await generateUserNotifications({
        ...user,
        total_microdollars_acquired: 2_000_000,
      });
      expect(atBoundary.map(notification => notification.id)).not.toContain('low-credit-warning');

      const organization = await createTestOrganization('Notif Low Team', user.id, 0);
      organizationIds.push(organization.id);
      const inTeam = await generateUserNotifications(user);
      expect(inTeam.map(notification => notification.id)).not.toContain('low-credit-warning');
    } finally {
      jest.useRealTimers();
      await cleanup(userIds, organizationIds);
    }
  });
});
