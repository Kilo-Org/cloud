import type { SessionLiveActivityContentState } from '@kilocode/notifications';
import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sendLiveActivityApns } from './apns-live-activity';
import type * as ApnsLiveActivityModule from './apns-live-activity';
import { sendWidgetApns } from './apns-widget';
import type * as ApnsWidgetModule from './apns-widget';
import { sendPushNotifications, type ExpoPushMessage } from './expo-push';
import type * as ExpoPushModule from './expo-push';
import { glanceableDeliveryDeps, selectWidgetTargets } from './glanceable-delivery-deps';
import { checkWidgetGrantRevocations } from '../auth';
import type { AndroidSessionSend, SessionCardSend } from './session-card-delivery';

// Registration reads find no row unless a test sets `fakeDb.rows`; only the
// provider gate and the cleanup failure label are under test.
const fakeDb = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  deleteError: undefined as Error | undefined,
  retired: [] as Record<string, unknown>[],
}));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () =>
          Object.assign(Promise.resolve(fakeDb.rows), { orderBy: async () => fakeDb.rows }),
      }),
    }),
    delete: () => ({
      where: async () => {
        if (fakeDb.deleteError) throw fakeDb.deleteError;
      },
    }),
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

const APNS_TS = 1_800_000_000;
const EXPO_TOKEN = 'expo-test-token';
const CONTENT = { name: 'Agents', props: '{}' };
const ALERT = { title: 'Agents', body: 'Working' };
const IOS_TOKENS = [{ token: 'ios-activity-token', event: 'update' as const }];
const EXPO_MESSAGE: ExpoPushMessage = { to: 'ExponentPushToken[device]' };
const IOS_SESSION_SEND: SessionCardSend = {
  token: 'ios-session-token',
  event: 'update',
  content: CONTENT,
  priority: 10,
  relevanceScore: 0.5,
};
// Only the gate reads this send, so its content is never built into a message.
const ANDROID_SESSION_SEND: AndroidSessionSend = {
  token: 'ExponentPushToken[android]',
  sessionId: 'ses_1',
  event: 'update',
  content: {} as SessionLiveActivityContentState,
};
const OPEN_GATES: [string, { WORKER_ENV: string; NOTIFICATIONS_PUSH_ENABLED: string }][] = [
  ['staging, switch true', { WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' }],
  ['development, switch false', { WORKER_ENV: 'development', NOTIFICATIONS_PUSH_ENABLED: 'false' }],
];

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
    ...vars,
  } as unknown as Env;
  return { env, expoGet, apnsGet, getBundle };
}

describe('glanceableDeliveryDeps staging push gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sendPushNotifications).mockResolvedValue({
      ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[device]' }],
      staleTokens: [],
      ticketErrors: [],
    });
    vi.mocked(sendLiveActivityApns).mockResolvedValue({ attempted: 1, ok: 1, failed: 0 });
    vi.mocked(sendWidgetApns).mockResolvedValue(undefined);
  });

  it.each([
    ['absent', {}],
    ['false', { NOTIFICATIONS_PUSH_ENABLED: 'false' }],
  ])('sends nothing in staging when the switch is %s', async (_label, vars) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { env, expoGet, apnsGet, getBundle } = fakeEnv({ WORKER_ENV: 'staging', ...vars });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    const expo = await deps.sendExpoPush([EXPO_MESSAGE]);
    const androidSession = await deps.sendAndroidSessionLiveUpdate?.(ANDROID_SESSION_SEND);
    const iosAggregate = await deps.sendIosLiveActivity(IOS_TOKENS, CONTENT, ALERT, APNS_TS);
    const iosSession = await deps.sendIosSessionLiveActivity?.(IOS_SESSION_SEND, APNS_TS);
    const widget = await deps.sendIosWidgetHints?.('user-1', null);

    expect({ expo, androidSession, iosAggregate, iosSession, widget }).toEqual({
      expo: undefined,
      androidSession: false,
      iosAggregate: undefined,
      iosSession: false,
      widget: undefined,
    });
    expect(expoGet).not.toHaveBeenCalled();
    expect(apnsGet).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(sendPushNotifications).not.toHaveBeenCalled();
    expect(sendLiveActivityApns).not.toHaveBeenCalled();
    expect(sendWidgetApns).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      ['notifications_push_disabled', { surface: 'expo_push' }],
      ['notifications_push_disabled', { surface: 'expo_push' }],
      ['notifications_push_disabled', { surface: 'apns' }],
      ['notifications_push_disabled', { surface: 'apns' }],
      ['notifications_push_disabled', { surface: 'apns' }],
    ]);
    // An intentional skip is not reported as a missing credential.
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(OPEN_GATES)('keeps every provider send in %s', async (_label, vars) => {
    const { env, expoGet, apnsGet } = fakeEnv(vars);
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    // A target is sent to only after a list returned its row: here legacy rows, with no grant.
    const row = { kind: 'ios_activity', updated_at: '2026-12-03T00:00:00.000Z', expired: false };
    fakeDb.rows = [
      { ...row, id: 'row-expo', token: String(EXPO_MESSAGE.to), locale: null },
      { ...row, id: 'row-ios', token: IOS_TOKENS[0].token },
      { ...row, id: 'row-session', token: IOS_SESSION_SEND.token, sessionId: 'ses_1' },
    ];
    await deps.listIosExpoTokens('user-1', null);
    await deps.listIosActivityTokens('user-1', null);
    await deps.listIosSessionActivityTokens?.('user-1', null);
    fakeDb.rows = [];

    await deps.sendExpoPush([EXPO_MESSAGE]);
    await deps.sendIosLiveActivity(IOS_TOKENS, CONTENT, ALERT, APNS_TS);
    const iosSession = await deps.sendIosSessionLiveActivity?.(IOS_SESSION_SEND, APNS_TS);
    await deps.sendIosWidgetHints?.('user-1', null);

    const credentials = {
      teamId: 'TEAMID',
      keyId: 'KEYID',
      topic: 'com.example.app',
      privateKeyPem: 'apns-test-key',
    };
    expect(iosSession).toBe(true);
    expect(expoGet).toHaveBeenCalledOnce();
    expect(sendPushNotifications).toHaveBeenCalledWith(
      [EXPO_MESSAGE],
      EXPO_TOKEN,
      undefined,
      expect.any(Function)
    );
    expect(apnsGet).toHaveBeenCalledTimes(3);
    expect(sendLiveActivityApns).toHaveBeenCalledTimes(2);
    for (const [params] of vi.mocked(sendLiveActivityApns).mock.calls) {
      expect(params.credentials).toEqual(credentials);
    }
    expect(sendWidgetApns).toHaveBeenCalledOnce();
    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].credentials).toEqual(credentials);
  });
});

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
    grant_expires_at?: string;
  }) {
    return {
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
    } finally {
      fakeDb.rows = [];
    }

    expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual([]);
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    try {
      await deps.sendIosWidgetHints?.('user-1', null);
      expect(vi.mocked(sendWidgetApns).mock.calls[0]?.[0].tokens).toEqual([]);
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
    const { env } = fakeEnv({ WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' });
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
});
