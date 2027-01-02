import { DrizzleQueryError } from 'drizzle-orm';
import { STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ApnsLiveActivityModule from './apns-live-activity';
import { sendLiveActivityApns } from './apns-live-activity';
import { sendWidgetApns } from './apns-widget';
import type * as ApnsWidgetModule from './apns-widget';
import { sendPushNotifications } from './expo-push';
import type * as ExpoPushModule from './expo-push';
import { glanceableDeliveryDeps, selectWidgetTargets } from './glanceable-delivery-deps';
import { checkWidgetGrantRevocations } from '../auth';
import { okBundle } from '../__tests__/sts-bundle';

// Registration reads find no row unless a test sets `fakeDb.rows`; only the
// provider gate and the cleanup failure label are under test.
const fakeDb = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  deleteError: undefined as Error | undefined,
  deleteCalls: 0,
  retired: [] as Record<string, unknown>[],
  selectCalls: 0,
  selectError: undefined as Error | undefined,
  lastLimit: undefined as number | undefined,
}));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => {
      fakeDb.selectCalls++;
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(fakeDb.rows), {
              orderBy: () => ({
                limit: async (limit: number) => {
                  fakeDb.lastLimit = limit;
                  if (fakeDb.selectError) throw fakeDb.selectError;
                  return fakeDb.rows.slice(0, limit);
                },
              }),
            }),
        }),
      };
    },
    delete: () => {
      fakeDb.deleteCalls++;
      return {
        where: async () => {
          if (fakeDb.deleteError) throw fakeDb.deleteError;
        },
      };
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          fakeDb.retired.push(values);
        },
      }),
    }),
  }),
}));
vi.mock('./expo-push', async importOriginal => ({
  ...(await importOriginal<typeof ExpoPushModule>()),
  sendPushNotifications: vi.fn(),
}));
vi.mock('./apns-live-activity', async importOriginal => ({
  ...(await importOriginal<typeof ApnsLiveActivityModule>()),
  sendLiveActivityApns: vi.fn(),
}));
vi.mock('./apns-widget', async importOriginal => ({
  ...(await importOriginal<typeof ApnsWidgetModule>()),
  sendWidgetApns: vi.fn(),
}));
vi.mock('../auth', () => ({ checkWidgetGrantRevocations: vi.fn() }));

const EXPO_TOKEN = 'expo-test-token';
function fakeEnv(vars: Record<string, unknown>) {
  const expoGet = vi.fn(async () => EXPO_TOKEN);
  const apnsGet = vi.fn(async () => 'apns-test-key');
  const getBundle = vi.fn();
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://test' },
    EXPO_ACCESS_TOKEN: { get: expoGet },
    APNS_PRIVATE_KEY: { get: apnsGet },
    APNS_TEAM_ID: 'TEAMID',
    APNS_KEY_ID: 'KEYID',
    APNS_TOPIC: 'com.example.app',
    STS: { getBundle },
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
    ...vars,
  } as unknown as Env;
  return { env, expoGet, apnsGet, getBundle };
}

describe('glanceableDeliveryDeps activity token cleanup', () => {
  it('rejects with only a fixed label when an expired session row delete fails', async () => {
    const token = 'ios-session-token-secret';
    fakeDb.rows = [
      {
        token,
        sessionId: 'ses_1',
        kind: 'ios_session_activity',
        id: 'row-1',
        updated_at: '2026-11-28T00:00:00.000Z',
        superseded_at: null,
        expired: true,
      },
    ];
    // A database error's message is the SQL plus its params.
    fakeDb.deleteError = new DrizzleQueryError(
      'delete from "user_activity_tokens" where "token" = $1',
      [token],
      new Error('connection reset')
    );
    const { env } = fakeEnv({ WORKER_ENV: 'production' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await expect(deps.listIosSessionActivityTokens?.('user-1', null)).rejects.toThrow(
        /^notifications_activity_token_cleanup_failed \(DrizzleQueryError\)$/
      );
    } finally {
      fakeDb.rows = [];
      fakeDb.deleteError = undefined;
    }
  });

  it('deletes all expired session rows in one batched query and returns only live rows', async () => {
    fakeDb.rows = [
      {
        token: 'expired-1',
        sessionId: 'ses_expired_1',
        kind: 'ios_session_activity',
        id: 'row-expired-1',
        updated_at: '2026-11-28T00:00:00.000Z',
        superseded_at: null,
        expired: true,
      },
      {
        token: 'expired-2',
        sessionId: 'ses_expired_2',
        kind: 'ios_session_activity',
        id: 'row-expired-2',
        updated_at: '2026-11-28T00:00:00.000Z',
        superseded_at: null,
        expired: true,
      },
      {
        token: 'live-1',
        sessionId: 'ses_live_1',
        kind: 'ios_session_activity',
        id: 'row-live-1',
        updated_at: '2026-11-28T00:00:00.000Z',
        superseded_at: null,
        expired: false,
      },
    ];
    fakeDb.deleteCalls = 0;
    const { env } = fakeEnv({ WORKER_ENV: 'production' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      const result = await deps.listIosSessionActivityTokens?.('user-1', null);

      expect(fakeDb.deleteCalls).toBe(1);
      expect(result).toEqual([{ token: 'live-1', sessionId: 'ses_live_1' }]);
    } finally {
      fakeDb.rows = [];
    }
  });

  it('canonicalizes a legacy uppercase activity token in the delivery list', async () => {
    const token = 'a1'.repeat(16);
    fakeDb.rows = [
      {
        token: token.toUpperCase(),
        kind: 'ios_activity',
        id: 'row-uppercase',
        updated_at: '2026-11-28T00:00:00.000Z',
        superseded_at: null,
        expired: false,
      },
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'production' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      const result = await deps.listIosActivityTokens('user-1', null);
      expect(result).toEqual([
        {
          token,
          kind: 'ios_activity',
          id: 'row-uppercase',
          updated_at: '2026-11-28T00:00:00.000Z',
          superseded: false,
        },
      ]);
    } finally {
      fakeDb.rows = [];
    }
  });

  it('keeps session rows for different followed sessions that share one token', async () => {
    const token = 'ab'.repeat(16);
    fakeDb.rows = [
      {
        token: token.toUpperCase(),
        sessionId: 'ses_first',
        kind: 'ios_session_activity',
        id: 'row-first',
        updated_at: '2026-11-28T00:00:02.000Z',
        superseded_at: null,
        expired: false,
      },
      {
        token,
        sessionId: 'ses_second',
        kind: 'ios_session_activity',
        id: 'row-second',
        updated_at: '2026-11-28T00:00:01.000Z',
        superseded_at: null,
        expired: false,
      },
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'production' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      const result = await deps.listIosSessionActivityTokens?.('user-1', null);
      expect(result).toEqual([
        { token, sessionId: 'ses_first' },
        { token, sessionId: 'ses_second' },
      ]);
    } finally {
      fakeDb.rows = [];
    }
  });

  it('skips the delete query when no session rows are expired', async () => {
    fakeDb.rows = [
      {
        token: 'live-1',
        sessionId: 'ses_live_1',
        kind: 'ios_session_activity',
        id: 'row-live-1',
        updated_at: '2026-11-28T00:00:00.000Z',
        superseded_at: null,
        expired: false,
      },
    ];
    fakeDb.deleteCalls = 0;
    const { env } = fakeEnv({ WORKER_ENV: 'production' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.listIosSessionActivityTokens?.('user-1', null);

      expect(fakeDb.deleteCalls).toBe(0);
    } finally {
      fakeDb.rows = [];
    }
  });
});

describe('glanceableDeliveryDeps scoped activity reads', () => {
  function activityRow(
    values: Partial<Record<string, unknown>> & { id: string; token: string; kind: string }
  ) {
    return {
      updated_at: '2026-11-28T00:00:00.000Z',
      superseded_at: null,
      retired_at: null,
      sessionId: null,
      utsSid: null,
      grant_id: null,
      grant_expires_at: null,
      expired: false,
      ...values,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fakeDb.selectCalls = 0;
    fakeDb.selectError = undefined;
    fakeDb.deleteCalls = 0;
    fakeDb.retired = [];
    vi.mocked(sendWidgetApns).mockResolvedValue(undefined);
  });

  it('reads user_activity_tokens once for all five scoped readers in one refresh', async () => {
    fakeDb.rows = [
      activityRow({ id: 'row-ios', token: 'ios-token', kind: 'ios_activity' }),
      activityRow({ id: 'row-android', token: 'android-token', kind: 'android_ongoing' }),
      activityRow({
        id: 'row-ios-session',
        token: 'ios-session-token',
        kind: 'ios_session_activity',
        sessionId: 'ses_ios',
      }),
      activityRow({
        id: 'row-android-session',
        token: 'android-session-token',
        kind: 'android_session_ongoing',
        sessionId: 'ses_android',
      }),
      activityRow({ id: 'row-widget', token: 'widget-token', kind: 'ios_widget' }),
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      const [iosActivities, hasAndroid, iosSessions, androidSessions] = await Promise.all([
        deps.listIosActivityTokens('user-1', null),
        deps.hasAndroidOngoingToken('user-1', null),
        deps.listIosSessionActivityTokens!('user-1', null),
        deps.listAndroidSessionTokens!('user-1', null),
        deps.sendIosWidgetHints!('user-1', null),
      ]);

      expect(fakeDb.selectCalls).toBe(1);
      expect(iosActivities.map(row => row.token)).toEqual(['ios-token']);
      expect(hasAndroid).toBe(true);
      expect(iosSessions).toEqual([{ token: 'ios-session-token', sessionId: 'ses_ios' }]);
      expect(androidSessions).toEqual([
        { token: 'android-session-token', sessionId: 'ses_android' },
      ]);
    } finally {
      fakeDb.rows = [];
    }
  });

  it('keeps separate scopes isolated and evicts a rejected read so the next call retries', async () => {
    fakeDb.rows = [activityRow({ id: 'row-ios', token: 'ios-token', kind: 'ios_activity' })];
    fakeDb.selectError = new Error('transient');
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await expect(deps.listIosActivityTokens('user-1', null)).rejects.toThrow('transient');
      fakeDb.selectError = undefined;
      await deps.listIosActivityTokens('user-1', null);
      await deps.listIosActivityTokens('user-1', null);
      await deps.listIosActivityTokens('user-1', 'org-1');
      await deps.listIosActivityTokens('user-2', null);
      await deps.listIosActivityTokens('user-1', 'null');

      expect(fakeDb.selectCalls).toBe(5);
    } finally {
      fakeDb.rows = [];
      fakeDb.selectError = undefined;
    }
  });

  it('invalidates the scope after deleting an expired session row', async () => {
    fakeDb.rows = [
      activityRow({
        id: 'row-expired',
        token: 'expired-token',
        kind: 'ios_session_activity',
        sessionId: 'ses_expired',
        expired: true,
      }),
      activityRow({ id: 'row-ios', token: 'ios-token', kind: 'ios_activity' }),
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.listIosSessionActivityTokens!('user-1', null);
      await deps.listIosActivityTokens('user-1', null);

      expect(fakeDb.deleteCalls).toBe(1);
      expect(fakeDb.selectCalls).toBe(2);
    } finally {
      fakeDb.rows = [];
    }
  });
});

describe('selectWidgetTargets', () => {
  it('keeps only the newest grant-bound row of an installation', () => {
    const rows = [
      { token: 'widget-token', grant_id: 'old-grant', updated_at: '2026-11-28T00:00:01.000Z' },
      { token: 'widget-token', grant_id: 'new-grant', updated_at: '2026-11-28T00:00:02.000Z' },
    ];
    expect(selectWidgetTargets(rows)).toEqual([rows[1]]);
  });

  it('keeps a legacy row that no grant bound', () => {
    const rows = [
      { token: 'legacy-token', grant_id: null, updated_at: '2026-11-28T00:00:01.000Z' },
    ];
    expect(selectWidgetTargets(rows)).toEqual(rows);
  });

  it('never delivers a legacy row beside a grant-bound row', () => {
    const rows = [
      { token: 'widget-token', grant_id: null, updated_at: '2026-11-28T00:00:02.000Z' },
      { token: 'widget-token', grant_id: 'grant', updated_at: '2026-11-28T00:00:01.000Z' },
    ];
    expect(selectWidgetTargets(rows)).toEqual([rows[1]]);
  });

  it('keeps one row for each installation', () => {
    const rows = [
      { token: 'widget-token', grant_id: 'grant-1', updated_at: '2026-11-28T00:00:01.000Z' },
      { token: 'other-token', grant_id: 'grant-2', updated_at: '2026-11-28T00:00:02.000Z' },
    ];
    expect(selectWidgetTargets(rows)).toEqual(rows);
  });
});

describe('glanceableDeliveryDeps widget targets', () => {
  const future = () => new Date(Date.now() + 3_600_000).toISOString();
  const past = () => new Date(Date.now() - 1_000).toISOString();
  const revision = 1_800_000_000_000;

  function widgetRow(values: {
    id: string;
    token: string;
    grant_id: string | null;
    updated_at: string;
    grant_revision?: number | null;
    grant_expires_at?: string | null;
  }) {
    return {
      kind: 'ios_widget',
      retired_at: null,
      grant_revision: revision,
      grant_expires_at: future(),
      ...values,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fakeDb.retired = [];
    vi.mocked(sendWidgetApns).mockResolvedValue(undefined);
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: [],
      held: [],
    });
  });

  it('delivers once per installation and never to a replaced grant row', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-old',
        token: 'widget-token',
        grant_id: 'old',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-new',
        token: 'widget-token',
        grant_id: 'new',
        updated_at: '2026-11-28T00:00:02.000Z',
      }),
      widgetRow({
        id: 'row-legacy',
        token: 'legacy-token',
        grant_id: null,
        updated_at: '2026-11-28T00:00:00.000Z',
      }),
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(sendWidgetApns).toHaveBeenCalledOnce();
    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual([
      'widget-token',
      'legacy-token',
    ]);
    expect(checkWidgetGrantRevocations).toHaveBeenCalledOnce();
    expect(vi.mocked(checkWidgetGrantRevocations).mock.calls[0]?.[1]).toEqual(['new']);
  });

  it('keeps a grant-bound widget row ahead of a newer legacy spelling of its token', async () => {
    const token = 'ab'.repeat(16);
    fakeDb.rows = [
      widgetRow({
        id: 'row-legacy',
        token: token.toUpperCase(),
        grant_id: null,
        grant_revision: null,
        grant_expires_at: null,
        updated_at: '2026-11-28T00:00:03.000Z',
      }),
      widgetRow({
        id: 'row-grant',
        token,
        grant_id: 'new',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
    ];
    fakeDb.deleteCalls = 0;
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: ['new'],
      held: [],
    });
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(sendWidgetApns).not.toHaveBeenCalled();
    expect(vi.mocked(checkWidgetGrantRevocations).mock.calls[0]?.[1]).toEqual(['new']);
    expect(fakeDb.retired).toEqual([{ retired_at: expect.anything() }]);
    expect(fakeDb.deleteCalls).toBe(0);
  });

  it('never delivers a grant row past its expiry', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-expired',
        token: 'widget-token',
        grant_id: 'new',
        updated_at: '2026-11-28T00:00:01.000Z',
        grant_expires_at: past(),
      }),
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(sendWidgetApns).not.toHaveBeenCalled();
    expect(checkWidgetGrantRevocations).not.toHaveBeenCalled();
  });

  it('never delivers a revoked grant row', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-revoked',
        token: 'widget-token',
        grant_id: 'new',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-legacy',
        token: 'legacy-token',
        grant_id: null,
        updated_at: '2026-11-28T00:00:00.000Z',
      }),
    ];
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: ['new'],
      held: [],
    });
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual(['legacy-token']);
    expect(fakeDb.retired).toEqual([{ retired_at: expect.anything() }]);
  });

  it('suppresses a held grant without retiring it, so delivery resumes when the hold clears', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-held',
        token: 'held-token',
        grant_id: 'held',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-live',
        token: 'live-token',
        grant_id: 'live',
        updated_at: '2026-11-28T00:00:02.000Z',
      }),
    ];
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: [],
      held: ['held'],
    });
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual(['live-token']);
    expect(fakeDb.retired).toEqual([]);
  });

  it('treats an answer without held as unavailable: grant rows are skipped without being retired', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-old-producer',
        token: 'live-token',
        grant_id: 'grant-live',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-revoked',
        token: 'revoked-token',
        grant_id: 'grant-revoked',
        updated_at: '2026-11-28T00:00:02.000Z',
      }),
    ];
    // The producer this deployment negotiates with always answers `held`. An answer without it
    // is unconfirmed, so no grant row wakes and none is retired: the registration stays and a
    // later hint delivers it once the answer is whole.
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: ['grant-revoked'],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
      expect(sendWidgetApns).not.toHaveBeenCalled();
      expect(fakeDb.retired).toEqual([]);
      expect(warn).toHaveBeenCalledWith('notifications_widget_grant_check_unavailable');
    } finally {
      fakeDb.rows = [];
      warn.mockRestore();
    }
  });

  it('keeps a legacy widget row waking when a grant answer omits held', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-grant',
        token: 'grant-token',
        grant_id: 'grant-live',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-legacy',
        token: 'legacy-token',
        grant_id: null,
        updated_at: '2026-11-28T00:00:00.000Z',
      }),
    ];
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: [],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
      expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual(['legacy-token']);
      expect(fakeDb.retired).toEqual([]);
      expect(warn).toHaveBeenCalledWith('notifications_widget_grant_check_unavailable');
    } finally {
      fakeDb.rows = [];
      warn.mockRestore();
    }
  });

  it('asks about each grant once when several installations share it', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-a',
        token: 'token-a',
        grant_id: 'shared',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-b',
        token: 'token-b',
        grant_id: 'shared',
        updated_at: '2026-11-28T00:00:02.000Z',
      }),
    ];
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(vi.mocked(checkWidgetGrantRevocations).mock.calls[0]?.[1]).toEqual(['shared']);
    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual(['token-a', 'token-b']);
  });

  it('caps scoped activity token reads at 500 rows', async () => {
    fakeDb.lastLimit = undefined;
    fakeDb.rows = Array.from({ length: 501 }, (_, index) =>
      widgetRow({
        id: `row-${index}`,
        token: `token-${index}`,
        grant_id: null,
        updated_at: '2026-11-28T00:00:00.000Z',
      })
    );
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(fakeDb.lastLimit).toBe(500);
    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toHaveLength(500);
  });

  it('reads grants in chunks of 200 and keeps a confirmed chunk when another fails', async () => {
    fakeDb.rows = Array.from({ length: 201 }, (_, index) =>
      widgetRow({
        id: `row-${index}`,
        token: `token-${index}`,
        grant_id: `grant-${index}`,
        updated_at: '2026-11-28T00:00:00.000Z',
      })
    );
    vi.mocked(checkWidgetGrantRevocations).mockImplementation(async (_env, sids) =>
      sids.length === 200
        ? { status: 'ok', revoked: [], held: [] }
        : { status: 'unavailable', retryAfterSeconds: 5 }
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
      warn.mockRestore();
    }

    expect(vi.mocked(checkWidgetGrantRevocations)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(checkWidgetGrantRevocations).mock.calls[0]?.[1]).toHaveLength(200);
    expect(vi.mocked(checkWidgetGrantRevocations).mock.calls[1]?.[1]).toHaveLength(1);
    // The confirmed chunk still delivers; only the failed chunk's grant is suppressed.
    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toHaveLength(200);
    expect(fakeDb.retired).toEqual([]);
  });

  it('drops grant rows when the revocation feed cannot answer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fakeDb.rows = [
      widgetRow({
        id: 'row-grant',
        token: 'widget-token',
        grant_id: 'new',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
      widgetRow({
        id: 'row-legacy',
        token: 'legacy-token',
        grant_id: null,
        updated_at: '2026-11-28T00:00:00.000Z',
      }),
    ];
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'unavailable',
      retryAfterSeconds: 5,
    });
    const { env } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    let warned: unknown[] = [];
    try {
      await deps.sendIosWidgetHints?.('user-1', null);
      warned = warn.mock.calls.map(call => call[0]);
    } finally {
      fakeDb.rows = [];
      warn.mockRestore();
    }

    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual(['legacy-token']);
    expect(warned).toEqual(['notifications_widget_grant_check_unavailable']);
  });

  it('retires a revoked grant without reading APNs credentials when nothing is deliverable', async () => {
    fakeDb.rows = [
      widgetRow({
        id: 'row-revoked',
        token: 'widget-token',
        grant_id: 'new',
        updated_at: '2026-11-28T00:00:01.000Z',
      }),
    ];
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: ['new'],
      held: [],
    });
    const { env, apnsGet, getBundle } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    // Retirement still happens; only the credential read and the send are skipped.
    expect(fakeDb.retired).toEqual([{ retired_at: expect.anything() }]);
    expect(sendWidgetApns).not.toHaveBeenCalled();
    expect(apnsGet).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('reads no APNs credentials when there are no widget rows', async () => {
    const { env, apnsGet, getBundle } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    await deps.sendIosWidgetHints?.('user-1', null);

    expect(sendWidgetApns).not.toHaveBeenCalled();
    expect(checkWidgetGrantRevocations).not.toHaveBeenCalled();
    expect(apnsGet).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
  });
});

describe('glanceableDeliveryDeps APNs key read failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs a bounded read_failed reason without the error message when the store read rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sentinel = 'sensitive-apns-key-material-fixture';
    const { env } = fakeEnv({
      WORKER_ENV: 'development',
      APNS_PRIVATE_KEY: { get: vi.fn(async () => Promise.reject(new Error(sentinel))) },
    });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosLiveActivity?.(
        [{ token: 'activity-token-fixture', event: 'update' }],
        { name: 'fixture', props: '{}' },
        {} as never,
        0
      );

      expect(sendLiveActivityApns).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'APNs Live Activity private key read failed; skipping Live Activity delivery',
        { reason: 'read_failed' }
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sentinel);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs the structured STS refusal reason when the bundle marks the key missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bundle = okBundle(
      {
        NEXTAUTH_SECRET: 'bundle-nextauth-fixture',
        INTERNAL_API_SECRET: 'bundle-internal-fixture',
        NOTIFICATIONS_EXPO_ACCESS_TOKEN: 'bundle-expo-fixture',
      },
      ['NOTIFICATIONS_APNS_PRIVATE_KEY']
    );
    const { env } = fakeEnv({
      WORKER_ENV: 'production',
      STS: { getBundle: vi.fn(async () => bundle) },
    });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosLiveActivity?.(
        [{ token: 'activity-token-fixture', event: 'update' }],
        { name: 'fixture', props: '{}' },
        {} as never,
        0
      );

      expect(sendLiveActivityApns).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'APNs Live Activity private key read failed; skipping Live Activity delivery',
        { reason: 'missing' }
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('glanceableDeliveryDeps empty sends skip credential reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakeDb.retired = [];
    vi.mocked(sendLiveActivityApns).mockResolvedValue({ attempted: 0, ok: 0, failed: 0 } as never);
  });

  it('sendIosLiveActivity with no tokens reads no APNs credentials', async () => {
    const { env, apnsGet, getBundle } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    await deps.sendIosLiveActivity?.([], {} as never, {} as never, 0);

    expect(sendLiveActivityApns).not.toHaveBeenCalled();
    expect(apnsGet).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('sendExpoPush with no messages reads no Expo secret', async () => {
    const { env, expoGet } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    await deps.sendExpoPush?.([]);

    expect(expoGet).not.toHaveBeenCalled();
  });
});

describe('glanceableDeliveryDeps credential memoization', () => {
  function activityRow(
    values: Record<string, unknown> & { id: string; token: string; kind: string }
  ) {
    return {
      updated_at: '2026-11-28T00:00:00.000Z',
      superseded_at: null,
      retired_at: null,
      sessionId: null,
      utsSid: null,
      grant_id: null,
      grant_expires_at: null,
      expired: false,
      ...values,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fakeDb.rows = [];
    fakeDb.retired = [];
    vi.mocked(sendLiveActivityApns).mockResolvedValue({ attempted: 1, ok: 1, failed: 0 } as never);
    vi.mocked(sendWidgetApns).mockResolvedValue(undefined);
    vi.mocked(checkWidgetGrantRevocations).mockResolvedValue({
      status: 'ok',
      revoked: [],
      held: [],
    });
    vi.mocked(sendPushNotifications).mockResolvedValue({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [],
    });
  });

  it('reads APNs credentials once across all iOS surfaces in one refresh', async () => {
    fakeDb.rows = [
      activityRow({
        id: 'row-session',
        token: 'ios-session-token',
        kind: 'ios_session_activity',
        sessionId: 'ses_1',
      }),
      activityRow({ id: 'row-activity', token: 'ios-activity-token', kind: 'ios_activity' }),
      activityRow({ id: 'row-widget', token: 'widget-token', kind: 'ios_widget' }),
    ];
    const { env, apnsGet } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    await deps.listIosSessionActivityTokens!('user-1', null);
    await deps.listIosActivityTokens('user-1', null);
    await deps.sendIosSessionLiveActivity?.(
      {
        token: 'ios-session-token',
        event: 'update',
        content: {} as never,
        priority: 5,
        relevanceScore: 0,
      },
      0
    );
    await deps.sendIosLiveActivity?.(
      [{ token: 'ios-activity-token', event: 'update' }],
      { name: 'fixture', props: '{}' },
      {} as never,
      0
    );
    await deps.sendIosWidgetHints?.('user-1', null);

    expect(apnsGet).toHaveBeenCalledTimes(1);
    const liveActivityCalls = vi.mocked(sendLiveActivityApns).mock.calls;
    expect(liveActivityCalls).toHaveLength(2);
    const widgetCall = vi.mocked(sendWidgetApns).mock.calls[0];
    expect(widgetCall).toBeDefined();
    expect(liveActivityCalls[1]?.[0].credentials).toBe(liveActivityCalls[0]?.[0].credentials);
    expect(widgetCall?.[0].credentials).toBe(liveActivityCalls[0]?.[0].credentials);
  });

  it('retries a failed APNs read, coalesces concurrent reads, and caches success', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let resolveApns!: (value: string) => void;
    const pending = new Promise<string>(resolve => {
      resolveApns = resolve;
    });
    const apnsGet = vi
      .fn()
      .mockRejectedValueOnce(new Error('fixture read failure'))
      .mockImplementationOnce(() => pending)
      .mockResolvedValue('apns-test-key');
    const { env } = fakeEnv({
      WORKER_ENV: 'development',
      APNS_PRIVATE_KEY: { get: apnsGet },
    });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    const tokens = [{ token: 'ios-activity-token', event: 'update' as const }];

    try {
      await deps.sendIosLiveActivity?.(tokens, { name: 'fixture', props: '{}' }, {} as never, 0);
      const concurrent = [
        deps.sendIosLiveActivity?.(tokens, { name: 'fixture', props: '{}' }, {} as never, 0),
        deps.sendIosLiveActivity?.(tokens, { name: 'fixture', props: '{}' }, {} as never, 0),
      ];
      expect(apnsGet).toHaveBeenCalledTimes(2);
      resolveApns('apns-test-key');
      await Promise.all(concurrent);
      await deps.sendIosLiveActivity?.(tokens, { name: 'fixture', props: '{}' }, {} as never, 0);

      expect(apnsGet).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        'APNs Live Activity private key read failed; skipping Live Activity delivery',
        { reason: 'read_failed' }
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('reads the Expo token once across Android session and Expo push surfaces per refresh', async () => {
    const { env, expoGet } = fakeEnv({ WORKER_ENV: 'development' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    await deps.sendAndroidSessionLiveUpdate?.({
      token: 'android-token-fixture',
      sessionId: 'ses-fixture',
      event: 'update',
      content: {} as never,
    });
    await deps.sendExpoPush?.([{ to: 'android-token-fixture', title: 'fixture' }]);
    expect(expoGet).toHaveBeenCalledTimes(1);

    const nextRefresh = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    await nextRefresh.sendExpoPush?.([{ to: 'android-token-fixture', title: 'fixture' }]);
    expect(expoGet).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendPushNotifications).mock.calls.map(call => call[1])).toEqual([
      EXPO_TOKEN,
      EXPO_TOKEN,
      EXPO_TOKEN,
    ]);
  });

  it('does not cache empty or rejected Expo reads and coalesces concurrent reads', async () => {
    let resolveExpo!: (value: string) => void;
    const pending = new Promise<string>(resolve => {
      resolveExpo = resolve;
    });
    const expoGet = vi
      .fn()
      .mockResolvedValueOnce('')
      .mockRejectedValueOnce(new Error('fixture read failure'))
      .mockImplementationOnce(() => pending);
    const { env } = fakeEnv({
      WORKER_ENV: 'development',
      EXPO_ACCESS_TOKEN: { get: expoGet },
    });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    const messages = [{ to: 'android-token-fixture', title: 'fixture' }];

    await deps.sendExpoPush?.(messages);
    expect(expoGet).toHaveBeenCalledTimes(1);
    await expect(deps.sendExpoPush?.(messages)).rejects.toThrow('fixture read failure');
    expect(expoGet).toHaveBeenCalledTimes(2);

    const concurrent = [deps.sendExpoPush?.(messages), deps.sendExpoPush?.(messages)];
    expect(expoGet).toHaveBeenCalledTimes(3);
    resolveExpo('memoized-expo-token');
    await Promise.all(concurrent);
    await deps.sendExpoPush?.(messages);

    expect(expoGet).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sendPushNotifications).mock.calls.map(call => call[1])).toEqual([
      '',
      'memoized-expo-token',
      'memoized-expo-token',
      'memoized-expo-token',
    ]);
  });
});

describe('glanceableDeliveryDeps discarded response bodies', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A body this read will not use: one chunk, never closed, and it records its cancel. */
  function unreadBody(cancelled: string[], label: string) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('discarded'));
      },
      cancel() {
        cancelled.push(label);
      },
    });
  }

  function snapshotEnv() {
    return fakeEnv({
      WORKER_ENV: 'development',
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      STS: {
        mintTokens: async () => ({
          status: 'ok',
          tokens: [
            {
              ...STS_WEB_GLANCEABLE_SNAPSHOT_READ,
              status: 'issued',
              token: 'snapshot-fixture',
              jti: 'snapshot-fixture',
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            },
          ],
        }),
      },
    }).env;
  }

  it('cancels the body of a non-2xx answer and keeps the failed read', async () => {
    const cancelled: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(unreadBody(cancelled, 'non-2xx'), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
      )
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deps = glanceableDeliveryDeps(snapshotEnv(), { waitUntil: vi.fn() });

    try {
      expect(await deps.buildSnapshot('user-1', null)).toBeNull();
      expect(cancelled).toEqual(['non-2xx']);
      expect(warn).toHaveBeenCalledWith('Glanceable snapshot route failed', { status: 503 });
    } finally {
      warn.mockRestore();
    }
  });

  it('cancels the body of a non-JSON answer and keeps the failed read', async () => {
    const cancelled: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(unreadBody(cancelled, 'non-JSON'), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          })
      )
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deps = glanceableDeliveryDeps(snapshotEnv(), { waitUntil: vi.fn() });

    try {
      expect(await deps.buildSnapshot('user-1', null)).toBeNull();
      expect(cancelled).toEqual(['non-JSON']);
      expect(warn).toHaveBeenCalledWith('Glanceable snapshot route returned a non-JSON response');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('glanceableDeliveryDeps trace context propagation', () => {
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const TRACESTATE = 'rojo=00f067aa0ba902b7';

  function snapshotEnv() {
    return fakeEnv({
      WORKER_ENV: 'development',
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      STS: {
        mintTokens: async () => ({
          status: 'ok',
          tokens: [
            {
              ...STS_WEB_GLANCEABLE_SNAPSHOT_READ,
              status: 'issued',
              token: 'snapshot-fixture',
              jti: 'snapshot-fixture',
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            },
          ],
        }),
      },
    }).env;
  }

  function captureSnapshotFetch() {
    const captured: RequestInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(init ?? {});
        return Response.json({ error: 'unavailable' }, { status: 503 });
      })
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return { captured, warn };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('attaches validated traceparent and tracestate headers without disturbing existing headers', async () => {
    const { captured, warn } = captureSnapshotFetch();
    const deps = glanceableDeliveryDeps(
      snapshotEnv(),
      { waitUntil: vi.fn() },
      {
        traceContext: {
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
          traceId: TRACEPARENT.split('-')[1]!,
        },
      }
    );

    expect(await deps.buildSnapshot('user-1', null)).toBeNull();

    const headers = new Headers(captured[0]?.headers);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBe(TRACESTATE);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toBe('Bearer snapshot-fixture');
    expect(captured[0]?.redirect).toBe('manual');
    expect(warn).toHaveBeenCalledWith('Glanceable snapshot route failed', { status: 503 });
  });

  it('drops a malformed traceparent instead of forwarding trace headers', async () => {
    const { captured } = captureSnapshotFetch();
    const deps = glanceableDeliveryDeps(
      snapshotEnv(),
      { waitUntil: vi.fn() },
      {
        traceContext: {
          traceparent: 'not-a-traceparent',
          tracestate: TRACESTATE,
          traceId: 'unused',
        },
      }
    );

    expect(await deps.buildSnapshot('user-1', null)).toBeNull();

    const headers = new Headers(captured[0]?.headers);
    expect(headers.has('traceparent')).toBe(false);
    expect(headers.has('tracestate')).toBe(false);
  });

  it('keeps a valid traceparent when tracestate is malformed or oversized', async () => {
    const { captured } = captureSnapshotFetch();
    const deps = glanceableDeliveryDeps(
      snapshotEnv(),
      { waitUntil: vi.fn() },
      {
        traceContext: {
          traceparent: TRACEPARENT,
          tracestate: 'a'.repeat(513),
          traceId: TRACEPARENT.split('-')[1]!,
        },
      }
    );

    expect(await deps.buildSnapshot('user-1', null)).toBeNull();

    const headers = new Headers(captured[0]?.headers);
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.has('tracestate')).toBe(false);
  });

  it('emits no trace headers for untraced callers', async () => {
    const { captured } = captureSnapshotFetch();
    const deps = glanceableDeliveryDeps(snapshotEnv(), { waitUntil: vi.fn() });

    expect(await deps.buildSnapshot('user-1', null)).toBeNull();

    const headers = new Headers(captured[0]?.headers);
    expect(headers.has('traceparent')).toBe(false);
    expect(headers.has('tracestate')).toBe(false);
  });
});
