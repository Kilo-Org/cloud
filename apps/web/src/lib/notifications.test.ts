import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  kilocode_users,
  maintenance_windows,
  microdollar_usage,
  type User,
} from '@kilocode/db/schema';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { autocompleteUsedNovember2026RedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateUserNotifications, passesLegacyExtensionGate } from './notifications';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(), set: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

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
  const SIX_WEEKS_SECONDS = 6 * 7 * 24 * 60 * 60;
  let user: User;

  async function notificationIds(): Promise<string[]> {
    const notifications = await generateUserNotifications(user);
    return notifications.map(n => n.id);
  }

  async function insertUsage(overrides: Partial<typeof microdollar_usage.$inferInsert> = {}) {
    await db.insert(microdollar_usage).values({
      kilo_user_id: user.id,
      cost: 0,
      input_tokens: 10,
      output_tokens: 5,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2026-11-15T12:00:00Z',
      provider: 'mistral',
      model: 'codestral-2508',
      ...overrides,
    });
  }

  // The usage existence check runs in its own `readDb` transaction; tell it apart from other
  // readers by its selected column, and record the statements it runs before the select.
  const isUsageSelect = (fields: unknown) =>
    typeof fields === 'object' &&
    fields !== null &&
    'id' in fields &&
    fields.id === microdollar_usage.id;

  const pgDialect = new PgDialect();

  type UsageQuerySpy = { selects: unknown[]; statements: string[] };

  function spyOnUsageSelect(failWith?: Error): UsageQuerySpy {
    const spy: UsageQuerySpy = { selects: [], statements: [] };
    const original = readDb.transaction.bind(readDb);
    jest.spyOn(readDb, 'transaction').mockImplementation(((
      run: Parameters<typeof readDb.transaction>[0],
      config?: Parameters<typeof readDb.transaction>[1]
    ) =>
      original(async tx => {
        const execute = tx.execute.bind(tx);
        const select = tx.select.bind(tx) as (fields?: unknown) => unknown;
        tx.execute = ((query: Parameters<typeof tx.execute>[0]) => {
          spy.statements.push(pgDialect.sqlToQuery(query as SQL).sql);
          return execute(query);
        }) as typeof tx.execute;
        tx.select = ((fields?: unknown) => {
          if (isUsageSelect(fields)) {
            spy.selects.push(fields);
            if (failWith) throw failWith;
          }
          return select(fields);
        }) as typeof tx.select;
        return run(tx);
      }, config)) as typeof readDb.transaction);
    return spy;
  }

  const usageSelectCalls = (spy: UsageQuerySpy) => spy.selects;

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
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    useFakeDate('2026-12-01T12:00:00Z');
    user = await insertTestUser();
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await db.delete(microdollar_usage).where(eq(microdollar_usage.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  });

  test('keys the cache per user', () => {
    expect(autocompleteUsedNovember2026RedisKey('a')).not.toBe(
      autocompleteUsedNovember2026RedisKey('b')
    );
  });

  test('shows the notification on a cached positive result without querying the database', async () => {
    jest.mocked(redisClient.get).mockResolvedValue('true');
    const select = spyOnUsageSelect();

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);

    expect(redisClient.get).toHaveBeenCalledWith(autocompleteUsedNovember2026RedisKey(user.id));
    expect(usageSelectCalls(select)).toHaveLength(0);
    expect(redisClient.set).not.toHaveBeenCalled();
  });

  test('hides the notification on a cached negative result without querying the database', async () => {
    jest.mocked(redisClient.get).mockResolvedValue('false');
    await insertUsage();
    const select = spyOnUsageSelect();

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);

    expect(usageSelectCalls(select)).toHaveLength(0);
    expect(redisClient.set).not.toHaveBeenCalled();
  });

  test.each(['codestral-2508', 'mercury-edit-2'])(
    'shows the notification and caches the result after a successful %s call in November',
    async model => {
      jest.mocked(redisClient.get).mockResolvedValue(null);
      await insertUsage({ model });

      await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);

      expect(redisClient.set).toHaveBeenCalledWith(
        autocompleteUsedNovember2026RedisKey(user.id),
        'true',
        { ex: SIX_WEEKS_SECONDS }
      );
    }
  );

  test('bounds the usage query with a 5 second statement timeout', async () => {
    jest.mocked(redisClient.get).mockResolvedValue(null);
    await insertUsage();
    const spy = spyOnUsageSelect();

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);

    expect(usageSelectCalls(spy)).toHaveLength(1);
    expect(spy.statements[0]).toBe("SET LOCAL statement_timeout = '5s'");
  });

  test('caches a negative result when there is no usage', async () => {
    jest.mocked(redisClient.get).mockResolvedValue(null);

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);

    expect(redisClient.set).toHaveBeenCalledWith(
      autocompleteUsedNovember2026RedisKey(user.id),
      'false',
      { ex: SIX_WEEKS_SECONDS }
    );
  });

  test.each([
    ['a chat model id', { model: 'mistralai/codestral-2508' }],
    ['a failed call', { has_error: true }],
    ['a December call', { created_at: '2026-12-01T00:00:00Z' }],
    ['an October call', { created_at: '2026-10-31T23:59:59Z' }],
    ['another model', { model: 'anthropic/claude-sonnet-4.6' }],
  ])('ignores %s', async (_name, overrides) => {
    jest.mocked(redisClient.get).mockResolvedValue(null);
    await insertUsage(overrides);

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);
  });

  test('ignores autocomplete calls made by other users', async () => {
    jest.mocked(redisClient.get).mockResolvedValue(null);
    const other = await insertTestUser();
    try {
      await db.insert(microdollar_usage).values({
        kilo_user_id: other.id,
        cost: 0,
        input_tokens: 10,
        output_tokens: 5,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: '2026-11-15T12:00:00Z',
        model: 'codestral-2508',
      });

      await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);
    } finally {
      await db.delete(microdollar_usage).where(eq(microdollar_usage.kilo_user_id, other.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, other.id));
    }
  });

  test('falls back to the database when Redis fails', async () => {
    jest.mocked(redisClient.get).mockRejectedValue(new Error('redis down'));
    jest.mocked(redisClient.set).mockRejectedValue(new Error('redis down'));
    await insertUsage();

    await expect(notificationIds()).resolves.toContain(NOTIFICATION_ID);
  });

  test('returns no notification and does not throw when the database fails', async () => {
    jest.mocked(redisClient.get).mockResolvedValue(null);
    spyOnUsageSelect(new Error('db down'));

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'autocomplete_removed_notification' },
    });
    expect(redisClient.set).not.toHaveBeenCalled();
  });

  test('does not touch Redis or the database once the notification has expired', async () => {
    useFakeDate('2027-01-15T00:00:00Z');
    const select = spyOnUsageSelect();

    await expect(notificationIds()).resolves.not.toContain(NOTIFICATION_ID);

    expect(redisClient.get).not.toHaveBeenCalled();
    expect(redisClient.set).not.toHaveBeenCalled();
    expect(usageSelectCalls(select)).toHaveLength(0);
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
