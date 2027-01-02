import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import type * as NotificationsModule from '@kilocode/notifications';
import type * as WebSharedDrizzleModule from '@kilocode/web-shared/lib/drizzle';
import type * as SpendAlertSettingsModule from '@/lib/spend-alerts/settings';

const mockExecute = jest.fn<(query: SQL) => Promise<{ rows: Record<string, unknown>[] }>>();
const mockReadSpendAlertSettings =
  jest.fn<typeof SpendAlertSettingsModule.readSpendAlertSettings>();

jest.mock('@kilocode/notifications', () => {
  const actual = jest.requireActual<typeof NotificationsModule>('@kilocode/notifications');
  return {
    ...actual,
    NOTIFICATION_PREFERENCE_COLUMNS: {
      ...actual.NOTIFICATION_PREFERENCE_COLUMNS,
      spendAlerts: 'balance_alerts_enabled',
    },
    NOTIFICATION_PREFERENCE_DEFAULTS: {
      ...actual.NOTIFICATION_PREFERENCE_DEFAULTS,
      spendAlerts: false,
    },
  };
});

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof WebSharedDrizzleModule>(
    '@kilocode/web-shared/lib/drizzle'
  );
  return { ...actual, db: { ...actual.db, execute: mockExecute } };
});

jest.mock('@/lib/spend-alerts/settings', () => {
  const actual = jest.requireActual<typeof SpendAlertSettingsModule>('@/lib/spend-alerts/settings');
  return {
    ...actual,
    readSpendAlertSettings: mockReadSpendAlertSettings,
  };
});

function collectColumnNames(
  value: unknown,
  names: Set<string>,
  seen = new WeakSet<object>()
): void {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  const node = value as { name?: unknown; queryChunks?: unknown };
  if (typeof node.name === 'string') {
    names.add(node.name);
    return;
  }
  if (Array.isArray(node.queryChunks)) {
    for (const chunk of node.queryChunks) collectColumnNames(chunk, names, seen);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectColumnNames(item, names, seen);
  }
}

async function callGet() {
  const [{ createCallerFactory, createTRPCRouter }, { spendAlertRouter }] = await Promise.all([
    import('@kilocode/web-shared/lib/trpc/init'),
    import('./spend-alert-router'),
  ]);
  const testRouter = createTRPCRouter({ spendAlerts: spendAlertRouter });
  const caller = createCallerFactory(testRouter)({
    user: {
      id: '00000000-0000-4000-8000-000000000001',
      google_user_name: 'Test User',
    } as User,
  });
  return caller.spendAlerts.get({});
}

describe('spendAlertRouter notification preference contract', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  test('reads the canonical spend-alert preference column', async () => {
    mockReadSpendAlertSettings.mockResolvedValue({
      scopeKey: 'user:00000000-0000-4000-8000-000000000001',
      enabled: false,
      hasSettings: false,
      rules: [],
      spend: {
        spend24hMicrodollars: 0,
        spend7dMicrodollars: 0,
        baselineHourlyMicrodollars: null,
      },
    });
    mockExecute.mockResolvedValue({
      rows: [{ categoryEnabled: true, hasPushToken: true }],
    });

    const result = await callGet();

    const query = mockExecute.mock.calls[0]?.[0];
    const columnNames = new Set<string>();
    collectColumnNames(query, columnNames);
    expect(columnNames.has('balance_alerts_enabled')).toBe(true);
    expect(columnNames.has('spend_alerts_enabled')).toBe(false);
    expect(result.pushCategoryEnabled).toBe(true);
  });

  test('falls back to the canonical missing-row default', async () => {
    mockReadSpendAlertSettings.mockResolvedValue({
      scopeKey: 'user:00000000-0000-4000-8000-000000000001',
      enabled: false,
      hasSettings: false,
      rules: [],
      spend: {
        spend24hMicrodollars: 0,
        spend7dMicrodollars: 0,
        baselineHourlyMicrodollars: null,
      },
    });
    mockExecute.mockResolvedValue({
      rows: [{ categoryEnabled: null, hasPushToken: true }],
    });

    const result = await callGet();

    expect(result.pushCategoryEnabled).toBe(false);
  });
});
