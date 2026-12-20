import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { eq, inArray } from 'drizzle-orm';
import { kilocode_users, maintenance_windows, usage_daily, type User } from '@kilocode/db/schema';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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
