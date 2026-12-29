import { DrizzleQueryError } from 'drizzle-orm';
import { STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ApnsLiveActivityModule from './apns-live-activity';
import { sendLiveActivityApns } from './apns-live-activity';
import { sendWidgetApns } from './apns-widget';
import type * as ApnsWidgetModule from './apns-widget';
import type * as ExpoPushModule from './expo-push';
import { glanceableDeliveryDeps, selectWidgetTargets } from './glanceable-delivery-deps';
import { checkWidgetGrantRevocations } from '../auth';
import { parseTraceContext, runWithTraceContext } from '../trace';

// Registration reads find no row unless a test sets `fakeDb.rows`; only the
// provider gate and the cleanup failure label are under test.
const fakeDb = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  deleteError: undefined as Error | undefined,
  deleteCalls: 0,
  retired: [] as Record<string, unknown>[],
  selectCalls: 0,
  selectError: undefined as Error | undefined,
}));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => {
      fakeDb.selectCalls++;
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(fakeDb.rows), {
              orderBy: async () => {
                if (fakeDb.selectError) throw fakeDb.selectError;
                return fakeDb.rows;
              },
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

describe('glanceableDeliveryDeps trace context', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const OTHER_TRACEPARENT = '00-11111111111111111111111111111111-2222222222222222-01';

  function captureSnapshot(traceContext?: { traceparent: string; tracestate?: string }) {
    const requests: Headers[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(new Headers(init.headers));
        return new Response(null, { status: 503 });
      })
    );
    const deps = glanceableDeliveryDeps(snapshotEnv(), { waitUntil: vi.fn() }, traceContext);
    return { deps, requests };
  }

  it('forwards ambient traceparent and tracestate on the snapshot fetch', async () => {
    const { deps, requests } = captureSnapshot();
    const trace = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: 'vendor=value' })
    );

    await runWithTraceContext(trace, () => deps.buildSnapshot('user-1', null));

    expect(requests).toHaveLength(1);
    expect(requests[0].get('traceparent')).toBe(TRACEPARENT);
    expect(requests[0].get('tracestate')).toBe('vendor=value');
  });

  it('uses explicit trace context without mixing ambient tracestate', async () => {
    const { deps, requests } = captureSnapshot({ traceparent: OTHER_TRACEPARENT });
    const ambient = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: 'ambient=value' })
    );

    await runWithTraceContext(ambient, () => deps.buildSnapshot('user-1', null));

    expect(requests).toHaveLength(1);
    expect(requests[0].get('traceparent')).toBe(OTHER_TRACEPARENT);
    expect(requests[0].has('tracestate')).toBe(false);
  });

  it('never falls back to ambient context when explicit traceparent is malformed', async () => {
    const ambient = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: 'ambient=value' })
    );
    const malformed = [
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      '00-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7',
    ];
    for (const traceparent of malformed) {
      const { deps, requests } = captureSnapshot({ traceparent, tracestate: 'explicit=value' });

      await runWithTraceContext(ambient, () => deps.buildSnapshot('user-1', null));

      expect(requests).toHaveLength(1);
      expect(requests[0].has('traceparent')).toBe(false);
      expect(requests[0].has('tracestate')).toBe(false);
    }
  });

  it('drops only malformed tracestate while preserving a valid traceparent', async () => {
    const malformedTracestate = ['', 'a'.repeat(513), 'bad\nstate', 'bad\u0001state'];
    for (const tracestate of malformedTracestate) {
      const { deps, requests } = captureSnapshot({ traceparent: TRACEPARENT, tracestate });

      await deps.buildSnapshot('user-1', null);

      expect(requests).toHaveLength(1);
      expect(requests[0].get('traceparent')).toBe(TRACEPARENT);
      expect(requests[0].has('tracestate')).toBe(false);
    }
  });

  it('omits trace headers when untraced or nested in an undefined scope', async () => {
    const { deps, requests } = captureSnapshot();
    const ambient = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: 'ambient=value' })
    );

    await deps.buildSnapshot('user-1', null);
    await runWithTraceContext(ambient, () =>
      runWithTraceContext(undefined, () => deps.buildSnapshot('user-1', null))
    );

    expect(requests).toHaveLength(2);
    for (const headers of requests) {
      expect(headers.has('traceparent')).toBe(false);
      expect(headers.has('tracestate')).toBe(false);
    }
  });

  it('keeps concurrent ambient trace contexts isolated on a shared deps instance', async () => {
    const captured: Array<{
      userId: string;
      traceparent: string | null;
      tracestate: string | null;
    }> = [];
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        if (typeof init.body !== 'string') throw new Error('Expected a JSON request body');
        const headers = new Headers(init.headers);
        const body = JSON.parse(init.body) as { userId: string };
        captured.push({
          userId: body.userId,
          traceparent: headers.get('traceparent'),
          tracestate: headers.get('tracestate'),
        });
        calls += 1;
        if (calls === 2) release();
        await gate;
        return new Response(null, { status: 503 });
      })
    );
    const deps = glanceableDeliveryDeps(snapshotEnv(), { waitUntil: vi.fn() });
    const first = parseTraceContext(
      new Headers({ traceparent: TRACEPARENT, tracestate: 'first=1' })
    );
    const second = parseTraceContext(
      new Headers({ traceparent: OTHER_TRACEPARENT, tracestate: 'second=2' })
    );

    await Promise.all([
      runWithTraceContext(first, () => deps.buildSnapshot('user-1', null)),
      runWithTraceContext(second, () => deps.buildSnapshot('user-2', null)),
    ]);

    expect(captured).toHaveLength(2);
    const byUser = new Map(captured.map(entry => [entry.userId, entry]));
    expect(byUser.get('user-1')).toEqual({
      userId: 'user-1',
      traceparent: TRACEPARENT,
      tracestate: 'first=1',
    });
    expect(byUser.get('user-2')).toEqual({
      userId: 'user-2',
      traceparent: OTHER_TRACEPARENT,
      tracestate: 'second=2',
    });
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
