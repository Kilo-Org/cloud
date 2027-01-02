import { DrizzleQueryError } from 'drizzle-orm';
import type { SessionLiveActivityContentState } from '@kilocode/notifications';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import type { GrantPair } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ApnsLiveActivityModule from './apns-live-activity';
import { sendLiveActivityApns } from './apns-live-activity';
import { sendWidgetApns } from './apns-widget';
import type * as ApnsWidgetModule from './apns-widget';
import type * as ExpoPushModule from './expo-push';
import { sendPushNotifications } from './expo-push';
import { glanceableDeliveryDeps, selectWidgetTargets } from './glanceable-delivery-deps';
import { pairKey } from './delivery-grants';
import {
  androidSessionMemoryKey,
  deliverSessionCards,
  type AndroidSessionSend,
  type SessionCardSend,
  type SessionCardSource,
} from './session-card-delivery';
import { checkWidgetGrantRevocations } from '../auth';
import { okBundle } from '../__tests__/sts-bundle';

// Registration reads find no row unless a test sets `fakeDb.rows`; only the
// provider gate and the cleanup failure label are under test.
const fakeDb = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  deleteError: undefined as Error | undefined,
  deleteCalls: 0,
  deleteConditions: [] as unknown[],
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
        where: async (condition: unknown) => {
          fakeDb.deleteConditions.push(condition);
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

function conditionStrings(value: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<object>();
  const visit = (node: unknown) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) visit(chunk);
    } else if ('value' in record && typeof record.value === 'string') {
      out.push(record.value);
    }
  };
  visit(value);
  return out;
}

describe('glanceableDeliveryDeps batched session card delivery', () => {
  const LIVE_SID = '00000000-0000-4000-8000-000000000001';
  const REVOKED_SID = '00000000-0000-4000-8000-000000000002';
  const HELD_SID = '00000000-0000-4000-8000-000000000003';
  const SHARED_TOKEN = 'ExponentPushToken[shared-device]';
  const updatedAt = '2026-10-12T10:00:00.000Z';

  function row(values: {
    id: string;
    token: string;
    kind: 'ios_session_activity' | 'android_session_ongoing';
    sessionId: string;
    utsSid: string | null;
  }) {
    return {
      updated_at: updatedAt,
      superseded_at: null,
      retired_at: null,
      grant_id: null,
      grant_expires_at: null,
      expired: false,
      ...values,
    };
  }

  function grantedEnv() {
    const state = {
      live: new Set<string>(),
      held: new Set<string>(),
      down: false,
      asked: [] as GrantPair[][],
    };
    const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'minted.uts.token',
        jti: 'jti-grants',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    const { env, apnsGet, expoGet } = fakeEnv({
      WORKER_ENV: 'development',
      STS: { mintTokens, getBundle: vi.fn() },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = (await new Request(input, init).json()) as { pairs: GrantPair[] };
      state.asked.push(body.pairs);
      if (state.down) return new Response(null, { status: 503 });
      return Response.json({
        live: body.pairs.filter(pair => state.live.has(pairKey(pair.user_id, pair.sid))),
        held: body.pairs.filter(pair => state.held.has(pairKey(pair.user_id, pair.sid))),
      });
    });
    return { env, state, fetchSpy, apnsGet, expoGet };
  }

  function source(sessionId: string): SessionCardSource {
    return {
      sessionId,
      row: {
        title: 'Fixture session',
        status: 'busy',
        statusUpdatedAt: '2026-10-12T09:00:00.000Z',
        scheduledAt: null,
        approvalKey: null,
      },
    };
  }

  function androidSend(token: string, sessionId: string): AndroidSessionSend {
    return {
      token,
      sessionId,
      event: 'update',
      content: { sessionId } as never,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fakeDb.rows = [];
    fakeDb.deleteCalls = 0;
    fakeDb.deleteConditions = [];
    fakeDb.deleteError = undefined;
    vi.mocked(sendPushNotifications).mockReset();
  });

  afterEach(() => {
    fakeDb.rows = [];
    vi.restoreAllMocks();
  });

  it('checks mixed live, revoked, held, malformed and legacy Android grants in one batch', async () => {
    fakeDb.rows = [
      row({
        id: 'row-live',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_live',
        utsSid: LIVE_SID,
      }),
      row({
        id: 'row-revoked',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_revoked',
        utsSid: REVOKED_SID,
      }),
      row({
        id: 'row-held',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_held',
        utsSid: HELD_SID,
      }),
      row({
        id: 'row-malformed',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_malformed',
        utsSid: 'not-a-uuid',
      }),
      row({
        id: 'row-legacy',
        token: 'ExponentPushToken[legacy-device]',
        kind: 'android_session_ongoing',
        sessionId: 'ses_legacy',
        utsSid: null,
      }),
    ];
    const { env, state, fetchSpy } = grantedEnv();
    state.live.add(pairKey('user-1', LIVE_SID));
    state.held.add(pairKey('user-1', HELD_SID));
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    await deps.listAndroidSessionTokens!('user-1', null);
    const admitted: string[] = [];
    vi.mocked(sendPushNotifications).mockImplementation(
      async (messages, _token, _current, admit, options) => {
        const submitted = admit === undefined ? messages : await admit(messages);
        for (const message of submitted) {
          const sessionId = (message.data as { content: { sessionId: string } }).content.sessionId;
          admitted.push(sessionId);
          options?.onMessageOutcome?.(message, { status: 'accepted', ticketId: `t-${sessionId}` });
        }
        return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
      }
    );

    const outcomes = await deps.sendAndroidSessionLiveUpdates!([
      androidSend(SHARED_TOKEN, 'ses_live'),
      androidSend(SHARED_TOKEN, 'ses_revoked'),
      androidSend(SHARED_TOKEN, 'ses_held'),
      androidSend(SHARED_TOKEN, 'ses_malformed'),
      androidSend('ExponentPushToken[legacy-device]', 'ses_legacy'),
      androidSend('ExponentPushToken[unlisted]', 'ses_unlisted'),
    ]);

    expect(admitted).toEqual(['ses_live', 'ses_legacy']);
    expect(outcomes.map(outcome => outcome.status)).toEqual([
      'accepted',
      'skipped',
      'skipped',
      'skipped',
      'accepted',
      'skipped',
    ]);
    expect(state.asked).toEqual([
      [
        { user_id: 'user-1', sid: LIVE_SID },
        { user_id: 'user-1', sid: REVOKED_SID },
        { user_id: 'user-1', sid: HELD_SID },
      ],
    ]);
    fetchSpy.mockRestore();
  });

  it('fails closed for stamped Android cards and still sends legacy cards while UTS is unavailable', async () => {
    fakeDb.rows = [
      row({
        id: 'row-stamped',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_stamped',
        utsSid: LIVE_SID,
      }),
      row({
        id: 'row-legacy',
        token: 'ExponentPushToken[legacy-device]',
        kind: 'android_session_ongoing',
        sessionId: 'ses_legacy',
        utsSid: null,
      }),
    ];
    const { env, state, fetchSpy } = grantedEnv();
    state.down = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    await deps.listAndroidSessionTokens!('user-1', null);
    const admitted: string[] = [];
    vi.mocked(sendPushNotifications).mockImplementation(
      async (messages, _token, _current, admit, options) => {
        const submitted = admit === undefined ? messages : await admit(messages);
        for (const message of submitted) {
          const sessionId = (message.data as { content: { sessionId: string } }).content.sessionId;
          admitted.push(sessionId);
          options?.onMessageOutcome?.(message, { status: 'accepted', ticketId: `t-${sessionId}` });
        }
        return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
      }
    );

    const outcomes = await deps.sendAndroidSessionLiveUpdates!([
      androidSend(SHARED_TOKEN, 'ses_stamped'),
      androidSend('ExponentPushToken[legacy-device]', 'ses_legacy'),
    ]);

    expect(admitted).toEqual(['ses_legacy']);
    expect(outcomes.map(outcome => outcome.status)).toEqual(['skipped', 'accepted']);
    expect(state.asked).toHaveLength(1);
    fetchSpy.mockRestore();
    warn.mockRestore();
  });

  it('correlates mixed tickets on one device to their own session and keeps memory per card', async () => {
    fakeDb.rows = [
      row({
        id: 'row-a',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_a',
        utsSid: LIVE_SID,
      }),
      row({
        id: 'row-b',
        token: SHARED_TOKEN,
        kind: 'android_session_ongoing',
        sessionId: 'ses_b',
        utsSid: LIVE_SID,
      }),
    ];
    const { env, state, fetchSpy } = grantedEnv();
    state.live.add(pairKey('user-1', LIVE_SID));
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    vi.mocked(sendPushNotifications).mockImplementation(
      async (messages, _token, _current, admit, options) => {
        const submitted = admit === undefined ? messages : await admit(messages);
        for (const message of submitted) {
          const sessionId = (message.data as { content: { sessionId: string } }).content.sessionId;
          if (sessionId === 'ses_a') {
            options?.onMessageOutcome?.(message, { status: 'accepted', ticketId: 'ticket-a' });
          } else {
            options?.onMessageOutcome?.(message, { status: 'stale' });
          }
        }
        return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
      }
    );
    const memory = new Map<string, SessionLiveActivityContentState>();
    await deliverSessionCards(
      {
        userId: 'user-1',
        organizationId: null,
        sources: [source('ses_a'), source('ses_b')],
        updatedAt,
        timestampSeconds: 7,
        nowSeconds: Date.parse(updatedAt) / 1000,
      },
      {
        ...deps,
        sessionCardMemory: {
          list: async () => new Map(memory),
          put: async (key, content) => {
            memory.set(key, content);
          },
          delete: async keys => {
            for (const key of keys) memory.delete(key);
          },
        },
      }
    );

    expect([...memory.keys()]).toEqual([androidSessionMemoryKey(SHARED_TOKEN, 'ses_a')]);
    const deleted = fakeDb.deleteConditions.flatMap(conditionStrings);
    expect(deleted).toContain('ses_b');
    expect(deleted).not.toContain('ses_a');
    expect(fakeDb.deleteCalls).toBe(1);
    fetchSpy.mockRestore();
  });

  it('checks iOS grant pairs in bounded groups right before each group of APNs sends', async () => {
    const pairs = Array.from({ length: 201 }, (_, index) => ({
      token: index.toString(16).padStart(64, '0'),
      sessionId: `ses_${index}`,
      sid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    }));
    fakeDb.rows = pairs.map((pair, index) =>
      row({
        id: `row-${index}`,
        token: pair.token,
        kind: 'ios_session_activity',
        sessionId: pair.sessionId,
        utsSid: pair.sid,
      })
    );
    const { env, state, fetchSpy } = grantedEnv();
    for (const pair of pairs) state.live.add(pairKey('user-1', pair.sid));
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    const listed = await deps.listIosSessionActivityTokens!('user-1', null);
    let sends = 0;
    vi.mocked(sendLiveActivityApns).mockImplementation(async () => {
      sends++;
      if (sends === 1) state.live.clear();
      return { attempted: 1, ok: 1, failed: 0 };
    });
    const planned: SessionCardSend[] = listed.map(({ token }) => ({
      token,
      event: 'update',
      content: { name: 'SessionLiveActivity', props: '{}' },
      priority: 5,
      relevanceScore: 1,
    }));

    const outcomes = await deps.sendIosSessionLiveActivities!(planned, 7);

    expect(state.asked.map(group => group.length)).toEqual([200, 1]);
    expect(outcomes.slice(0, 200).every(outcome => outcome.status === 'accepted')).toBe(true);
    expect(outcomes[200]?.status).toBe('skipped');
    expect(sends).toBe(200);
    fetchSpy.mockRestore();
  });

  it('honors the UTS pair limit for Android without dropping later deliverable cards', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: `row-${index}`,
      token: `ExponentPushToken[device-${index}]`,
      kind: 'android_session_ongoing' as const,
      sessionId: `ses_${index}`,
      utsSid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      superseded_at: null,
    }));
    fakeDb.rows = rows;
    const { env, state, fetchSpy } = grantedEnv();
    for (const item of rows) state.live.add(pairKey('user-1', item.utsSid));
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });
    await deps.listAndroidSessionTokens!('user-1', null);
    const admitted: string[] = [];
    vi.mocked(sendPushNotifications).mockImplementation(
      async (messages, _token, _current, admit, options) => {
        const submitted = admit === undefined ? messages : await admit(messages);
        for (const message of submitted) {
          const sessionId = (message.data as { content: { sessionId: string } }).content.sessionId;
          admitted.push(sessionId);
          options?.onMessageOutcome?.(message, { status: 'accepted', ticketId: `t-${sessionId}` });
        }
        return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
      }
    );

    const outcomes = await deps.sendAndroidSessionLiveUpdates!(
      rows.map(item => androidSend(item.token, item.sessionId))
    );

    expect(admitted).toHaveLength(201);
    expect(state.asked.map(group => group.length)).toEqual([200, 1]);
    expect(outcomes.every(outcome => outcome.status === 'accepted')).toBe(true);
    fetchSpy.mockRestore();
  });

  it('returns empty outcomes for empty batch sends without reading credentials', async () => {
    const { env, fetchSpy, apnsGet, expoGet } = grantedEnv();
    const deps = glanceableDeliveryDeps(env, { waitUntil: vi.fn() });

    expect(await deps.sendIosSessionLiveActivities!([], 7)).toEqual([]);
    expect(await deps.sendAndroidSessionLiveUpdates!([])).toEqual([]);
    expect(apnsGet).not.toHaveBeenCalled();
    expect(expoGet).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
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
