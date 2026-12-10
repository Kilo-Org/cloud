import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { DrizzleQueryError, getTableName } from 'drizzle-orm';
import { GLANCEABLE_SNAPSHOT_EXPIRY_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import type { DispatchPushInput, DispatchPushOutcome, PushData } from '@kilocode/notifications';

import { diagnosticMessageAcrossRpc } from '../lib/diagnostic-error';
import { sendPushNotifications } from '../lib/expo-push';
import { setPushSinkModeForTesting } from '../lib/push-sink';
import * as dbClient from '@kilocode/db/client';
import { NotificationChannelDO } from '../dos/NotificationChannelDO';

vi.mock('../lib/expo-push', () => ({
  sendPushNotifications: vi.fn(async () => ({
    ticketTokenPairs: [{ ticketId: 't1', token: 'tok1' }],
    staleTokens: [],
    ticketErrors: [],
  })),
}));

type DbState = {
  tokens: {
    user_id: string;
    token: string;
    id?: string;
    updatedAt?: string;
    app_version?: string | null;
    locale?: string | null;
    uts_sid?: string | null;
  }[];
  staleTokensToDelete?: string[];
  deleteCalls?: number;
  /** When set, every delete throws this error. */
  deleteError?: Error;
  /** When set, the `user_push_tokens` read throws this error. */
  tokenLookupError?: Error;
  // When set, the `user_notification_preferences` read returns this value.
  // When unset, the read returns an absent row (treated as 'generic').
  previews?: 'generic' | 'full';
  // When true, the `user_notification_preferences` read throws.
  previewsThrows?: boolean;
  briefingEnabled?: boolean;
  briefingReadThrows?: boolean;
  briefingReports?: { facts: unknown; morningEndAt: string }[];
  onBriefingReportRead?: () => void;
  /** Rows the DO wrote to `user_notification_history`, in insert order. */
  historyInserts?: Record<string, unknown>[];
  /** When set, a history insert throws this error instead of recording. */
  historyInsertError?: Error;
};

function installDbMock(state: DbState) {
  const fakeDb = {
    select: () => ({
      from: (table: Parameters<typeof getTableName>[0]) => {
        const readRows = async () => {
          const tableName = getTableName(table);
          if (tableName === 'user_push_tokens') {
            if (state.tokenLookupError) throw state.tokenLookupError;
            return state.tokens.map(t => ({
              id: t.id ?? `id-${t.token}`,
              token: t.token,
              app_version: t.app_version ?? null,
              locale: t.locale ?? null,
              utsSid: t.uts_sid ?? null,
              updatedAt: t.updatedAt ?? '1700000000.5',
            }));
          }
          if (tableName === 'user_notification_preferences') {
            if (state.previewsThrows) throw new Error('previews read failed');
            return state.previews ? [{ notification_previews: state.previews }] : [];
          }
          if (tableName === 'agent_briefing_preferences') {
            if (state.briefingReadThrows) throw new Error('briefing read failed');
            return state.briefingEnabled === undefined ? [] : [{ enabled: state.briefingEnabled }];
          }
          if (tableName === 'agent_briefing_snapshots') {
            state.onBriefingReportRead?.();
            return state.briefingReports ?? [];
          }
          return [];
        };
        const where = () => {
          const result = readRows();
          return Object.assign(result, { limit: () => result });
        };
        const query = {
          where,
          innerJoin: () => query,
          leftJoin: () => query,
        };
        return query;
      },
    }),
    insert: (table: Parameters<typeof getTableName>[0]) => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => undefined,
        onConflictDoNothing: async () => {
          if (getTableName(table) !== 'user_notification_history') return;
          if (state.historyInsertError) throw state.historyInsertError;
          (state.historyInserts ??= []).push(row);
        },
      }),
    }),
    delete: () => ({
      where: async () => {
        if (state.deleteError) throw state.deleteError;
        state.deleteCalls = (state.deleteCalls ?? 0) + 1;
        const staleTokens = new Set(state.staleTokensToDelete ?? []);
        state.tokens = state.tokens.filter(row => !staleTokens.has(row.token));
      },
    }),
  };
  vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(
    fakeDb as unknown as ReturnType<typeof dbClient.getWorkerDb>
  );
}

const baseInput = (over: Partial<DispatchPushInput> = {}): DispatchPushInput => ({
  userId: 'user-1',
  presenceContext: '/presence/kiloclaw/sb1/conv1',
  idempotencyKey: 'k1',
  badge: { badgeBucket: 'conv1', delta: 1 },
  push: {
    title: 'T',
    body: 'B',
    data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'attention' },
    sound: 'default',
    priority: 'high',
  },
  ...over,
});

function getDO(name = 'user-1') {
  const id = env.NOTIFICATION_CHANNEL_DO.idFromName(name);
  return env.NOTIFICATION_CHANNEL_DO.get(id);
}

afterEach(() => {
  for (const [messages] of vi.mocked(sendPushNotifications).mock.calls) {
    for (const message of messages) expect(message).not.toHaveProperty('badge');
  }
});

describe('NotificationChannelDO.dispatchPush', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
  });

  it('returns suppressed_presence when EVENT_SERVICE.isUserInContext is true', async () => {
    installDbMock({ tokens: [{ user_id: 'user-1', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(true);
    const result = await getDO().dispatchPush(baseInput());
    expect(result.kind).toBe('suppressed_presence');
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it('records presence suppression as terminal idempotency', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    const presenceSpy = vi
      .spyOn(env.EVENT_SERVICE, 'isUserInContext')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const stub = getDO('user-suppressed-idem');
    const input = baseInput({
      userId: 'user-suppressed-idem',
      idempotencyKey: 'k-suppressed-idem',
    });

    const first = await stub.dispatchPush(input);
    const second = await stub.dispatchPush(input);

    expect(first.kind).toBe('suppressed_presence');
    expect(second.kind).toBe('duplicate');
    expect(presenceSpy).toHaveBeenCalledOnce();
    expect(sendPushNotifications).not.toHaveBeenCalled();

    const stored = await runInDurableObject(stub, async (_inst, state) => {
      const buckets = await state.storage.list<number>({ prefix: 'bucket:' });
      return {
        buckets: Array.from(buckets.entries()),
        total: await state.storage.get<number>('total'),
        idem: await state.storage.get<{ stage: string; ts: number }>('idem:k-suppressed-idem'),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(stored.buckets).toEqual([]);
    expect(stored.total).toBeUndefined();
    expect(stored.idem).toMatchObject({ stage: 'suppressed' });
    expect(stored.alarm).not.toBeNull();
  });

  it('skips presence lookup when presence suppression is explicitly disabled', async () => {
    installDbMock({ tokens: [] });
    const presenceSpy = vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(false);
    const result = await getDO('user-no-presence-context').dispatchPush(
      baseInput({
        userId: 'user-no-presence-context',
        presenceContext: null,
        idempotencyKey: 'k-no-presence-context',
      })
    );
    expect(result.kind).toBe('no_tokens');
    expect(presenceSpy).not.toHaveBeenCalled();
  });

  it('returns no_tokens when the user has no push tokens', async () => {
    installDbMock({ tokens: [] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(false);
    const result = await getDO('user-no-tokens').dispatchPush(
      baseInput({ userId: 'user-no-tokens' })
    );
    expect(result.kind).toBe('no_tokens');
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it('records unread badge buckets even when the user has no push tokens', async () => {
    installDbMock({ tokens: [] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-no-token-badge');

    const result = await stub.dispatchPush(
      baseInput({ userId: 'user-no-token-badge', idempotencyKey: 'k-no-token-badge' })
    );

    expect(result.kind).toBe('no_tokens');
    expect(sendPushNotifications).not.toHaveBeenCalled();
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
    await expect(stub.markBucketRead('conv1')).resolves.toBe(0);
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([]);
  });

  it('does not send a late push when a no-token dispatch is replayed after token registration', async () => {
    const dbState: DbState = { tokens: [] };
    installDbMock(dbState);
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-no-token-replay');
    const input = baseInput({
      userId: 'user-no-token-replay',
      idempotencyKey: 'k-no-token-replay',
    });

    const first = await stub.dispatchPush(input);
    dbState.tokens.push({ user_id: 'user-no-token-replay', token: 'tok-after-first-dispatch' });
    const second = await stub.dispatchPush(input);

    expect(first.kind).toBe('no_tokens');
    expect(second.kind).toBe('duplicate');
    expect(sendPushNotifications).not.toHaveBeenCalled();
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
  });

  it('delivers and increments badges when presence lookup rejects', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockRejectedValueOnce(
      new Error('rpc down for user-presence-fail-open')
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stub = getDO('user-presence-fail-open');

    try {
      const result = await stub.dispatchPush(
        baseInput({
          userId: 'user-presence-fail-open',
          idempotencyKey: 'k-presence-fail-open',
        })
      );

      expect(result.kind).toBe('delivered');
      expect(warnSpy).toHaveBeenCalledWith(
        'Presence lookup failed while dispatching push; continuing delivery',
        {
          presenceContext: '/presence/kiloclaw/sb1/conv1',
          badgeBucket: 'conv1',
          error: 'notifications_presence_lookup_failed (Error)',
        }
      );
      expect(sendPushNotifications).toHaveBeenCalledOnce();
      const stored = await runInDurableObject(stub, async (_inst, state) => ({
        bucket: await state.storage.get<number>('bucket:conv1'),
        total: await state.storage.get<number>('total'),
      }));
      expect(stored).toEqual({ bucket: 1, total: 1 });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('delivers, increments bucket in DO storage, writes idempotency key', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(false);
    const stub = getDO('user-deliver');

    const result = await stub.dispatchPush(baseInput({ idempotencyKey: 'k-deliver' }));

    expect(result.kind).toBe('delivered');
    expect(sendPushNotifications).toHaveBeenCalledOnce();

    // Bucket persisted to DO storage.
    const stored = await runInDurableObject(stub, async (_inst, state) => ({
      bucket: await state.storage.get<number>('bucket:conv1'),
      total: await state.storage.get<number>('total'),
    }));
    expect(stored).toEqual({ bucket: 1, total: 1 });
  });

  it('does not reread the aggregate total after a non-retry badge increment', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(false);
    const stub = getDO('user-total-read-once');
    const input = baseInput({
      userId: 'user-total-read-once',
      idempotencyKey: 'k-total-read-once',
    });

    const result = await runInDurableObject(stub, async (instance, state) => {
      const originalGet = state.storage.get.bind(state.storage);
      let totalReads = 0;
      state.storage.get = (<T = unknown>(key: string | string[]) => {
        if (Array.isArray(key)) return originalGet<T>(key);
        if (key === 'total') totalReads++;
        return originalGet<T>(key);
      }) as typeof state.storage.get;

      const outcome = await instance.dispatchPush(input);
      return { outcome, totalReads };
    });

    expect(result.outcome.kind).toBe('delivered');
    expect(result.totalReads).toBe(1);
  });

  it('returns failed and avoids delivered idempotency for non-stale Expo ticket errors', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [
        {
          errorCode: 'MessageTooBig',
          message: 'Message is too big',
          retryable: false,
        },
      ],
    });
    const stub = getDO('user-ticket-error');

    const result = await stub.dispatchPush(
      baseInput({ userId: 'user-ticket-error', idempotencyKey: 'k-ticket-error' })
    );

    expect(result).toEqual({
      kind: 'failed',
      error: 'Expo rejected 1 push ticket',
    });

    const stored = await runInDurableObject(stub, async (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-ticket-error')
    );
    expect(stored).toMatchObject({ stage: 'failed' });
  });

  it('treats all-stale Expo ticket results as terminal no-token dispatches', async () => {
    const dbState: DbState = {
      tokens: [
        { user_id: 'user-all-stale', token: 'tok-stale-1' },
        { user_id: 'user-all-stale', token: 'tok-stale-2' },
      ],
      staleTokensToDelete: ['tok-stale-1', 'tok-stale-2'],
    };
    installDbMock(dbState);
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [],
      staleTokens: ['tok-stale-1', 'tok-stale-2'],
      ticketErrors: [],
    });
    const receiptSpy = vi.spyOn(env.RECEIPTS_QUEUE, 'send');
    const stub = getDO('user-all-stale');
    const input = baseInput({
      userId: 'user-all-stale',
      idempotencyKey: 'k-all-stale',
    });

    const first = await stub.dispatchPush(input);
    const second = await stub.dispatchPush(input);

    expect(first).toEqual({ kind: 'no_tokens' });
    expect(second).toEqual({ kind: 'duplicate' });
    expect(dbState.tokens).toEqual([]);
    expect(dbState.deleteCalls).toBe(2);
    expect(receiptSpy).not.toHaveBeenCalled();
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
    await expect(stub.markBucketRead('conv1')).resolves.toBe(0);

    const stored = await runInDurableObject(stub, async (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-all-stale')
    );
    expect(stored).toMatchObject({ stage: 'no_tokens' });
  });

  it('keeps an unclassified empty Expo result retryable when push tokens exist', async () => {
    installDbMock({ tokens: [{ user_id: 'user-empty-expo-result', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [],
    });
    const stub = getDO('user-empty-expo-result');
    const input = baseInput({
      userId: 'user-empty-expo-result',
      badge: null,
      idempotencyKey: 'k-empty-expo-result',
    });

    const first = await stub.dispatchPush(input);
    const storedAfterFirst = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-empty-expo-result')
    );
    const second = await stub.dispatchPush(input);

    expect(first.kind).toBe('failed');
    expect(storedAfterFirst).toBeUndefined();
    expect(second).toEqual({ kind: 'delivered', tokenCount: 1 });
    expect(sendPushNotifications).toHaveBeenCalledTimes(2);
  });

  it('reports delivered tokenCount from accepted Expo tickets after stale cleanup', async () => {
    const dbState: DbState = {
      tokens: [
        { user_id: 'user-partial-stale', token: 'tok-accepted' },
        { user_id: 'user-partial-stale', token: 'tok-stale' },
      ],
      staleTokensToDelete: ['tok-stale'],
    };
    installDbMock(dbState);
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [{ ticketId: 'ticket-accepted', token: 'tok-accepted' }],
      staleTokens: ['tok-stale'],
      ticketErrors: [],
    });
    const stub = getDO('user-partial-stale');

    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-partial-stale',
        idempotencyKey: 'k-partial-stale',
      })
    );

    expect(result).toEqual({ kind: 'delivered', tokenCount: 1 });
    expect(dbState.tokens).toEqual([{ user_id: 'user-partial-stale', token: 'tok-accepted' }]);
    expect(dbState.deleteCalls).toBe(1);
  });

  // A database error's message is the SQL plus its params: here, the push token.
  const staleCleanupError = new DrizzleQueryError(
    'delete from "user_push_tokens" where "user_push_tokens"."token" in ($1)',
    ['ExponentPushToken[stale-secret]'],
    new Error('connection reset')
  );

  it('throws only a fixed label when stale push token cleanup fails', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-stale-cleanup-fails', token: 'ExponentPushToken[stale-secret]' }],
      deleteError: staleCleanupError,
    });
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [],
      staleTokens: ['ExponentPushToken[stale-secret]'],
      ticketErrors: [],
    });
    const stub = getDO('user-stale-cleanup-fails');

    const failure = await stub
      .dispatchPush(
        baseInput({ userId: 'user-stale-cleanup-fails', idempotencyKey: 'k-stale-cleanup-fails' })
      )
      .then(
        () => null,
        (error: unknown) => error
      );

    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : '';
    expect(message).toBe('notifications_stale_push_token_cleanup_failed (DrizzleQueryError)');
    expect(message).not.toContain('stale-secret');
    expect(diagnosticMessageAcrossRpc('expo_send', failure)).toBe(
      'notifications_stale_push_token_cleanup_failed (DrizzleQueryError)'
    );
    // Still thrown, so the dispatch stays retryable from its badge-time marker.
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ stage: string }>('idem:k-stale-cleanup-fails')
    );
    expect(stored).toMatchObject({ stage: 'pending' });
  });

  it('reports and repairs a failed accepted stale cleanup with fixed labels only', async () => {
    installDbMock({
      tokens: [
        { user_id: 'user-accepted-cleanup-fails', token: 'tok-accepted' },
        { user_id: 'user-accepted-cleanup-fails', token: 'ExponentPushToken[stale-secret]' },
      ],
      deleteError: staleCleanupError,
    });
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [{ ticketId: 'ticket-accepted', token: 'tok-accepted' }],
      staleTokens: ['ExponentPushToken[stale-secret]'],
      ticketErrors: [],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stub = getDO('user-accepted-cleanup-fails');
    const expected =
      'Accepted push bookkeeping failed: notifications_stale_push_token_cleanup_failed (DrizzleQueryError)';

    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-accepted-cleanup-fails',
        badge: null,
        idempotencyKey: 'k-accepted-cleanup-fails',
      })
    );
    await runInDurableObject(stub, async instance => {
      await (instance as unknown as { alarm: () => Promise<void> }).alarm();
    });

    expect(result).toEqual({ kind: 'failed', error: expected });
    expect(warn).toHaveBeenCalledWith('Accepted push bookkeeping repair failed', {
      error: expected,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('stale-secret');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ stage: string }>('idem:k-accepted-cleanup-fails')
    );
    expect(stored).toMatchObject({ stage: 'accepted' });
    warn.mockRestore();
  });

  it('throws only a fixed label when the push token lookup fails', async () => {
    installDbMock({
      tokens: [],
      tokenLookupError: new DrizzleQueryError(
        'select "token" from "user_push_tokens" where "user_push_tokens"."user_id" = $1',
        ['lookup-secret-param'],
        new Error('timeout')
      ),
    });

    const failure = await getDO('user-lookup-fails')
      .dispatchPush(baseInput({ userId: 'user-lookup-fails', idempotencyKey: 'k-lookup-fails' }))
      .then(
        () => null,
        (error: unknown) => error
      );

    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : '';
    expect(message).toBe('notifications_push_token_lookup_failed (DrizzleQueryError)');
    expect(message).not.toContain('lookup-secret-param');
    expect(diagnosticMessageAcrossRpc('expo_send', failure)).toBe(
      'notifications_push_token_lookup_failed (DrizzleQueryError)'
    );
  });

  it('records accepted ticket history despite mixed errors and replay', async () => {
    const state: DbState = {
      tokens: [
        { user_id: 'user-partial-ticket-error', token: 'tok-accepted' },
        { user_id: 'user-partial-ticket-error', token: 'tok-rate-limited' },
      ],
    };
    installDbMock(state);
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [{ ticketId: 'ticket-accepted', token: 'tok-accepted' }],
      staleTokens: [],
      ticketErrors: [
        {
          errorCode: 'MessageRateExceeded',
          message: 'Rate limited',
          retryable: true,
        },
      ],
    });
    const receiptSpy = vi.spyOn(env.RECEIPTS_QUEUE, 'send');
    const stub = getDO('user-partial-ticket-error');
    const input = baseInput({
      userId: 'user-partial-ticket-error',
      idempotencyKey: 'k-partial-ticket-error',
    });

    const first = await stub.dispatchPush(input);
    const second = await stub.dispatchPush(input);
    expect(state.historyInserts).toHaveLength(1);
    expect(state.historyInserts?.[0]).toMatchObject({
      user_id: 'user-partial-ticket-error',
      push_type: 'cloud_agent_session',
      idempotency_key: 'k-partial-ticket-error',
    });

    expect(first).toEqual({
      kind: 'failed',
      error: 'Expo rejected 1 push ticket',
    });
    expect(second).toEqual({ kind: 'duplicate' });
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages.map(message => message.to)).toEqual(['tok-accepted', 'tok-rate-limited']);
    expect(receiptSpy).toHaveBeenCalledWith(
      {
        ticketTokenPairs: [
          {
            registrationId: 'id-tok-accepted',
            registrationUpdatedAt: '1700000000.5',
            ticketId: 'ticket-accepted',
            token: 'tok-accepted',
          },
        ],
      },
      { delaySeconds: 900 }
    );
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);

    const stored = await runInDurableObject(stub, async (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-partial-ticket-error')
    );
    expect(stored).toMatchObject({ stage: 'failed' });
  });

  it('keeps retryable-only ticket failures non-terminal for a later retry', async () => {
    installDbMock({ tokens: [{ user_id: 'user-retry-ticket-error', token: 'tok-rate-limited' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockResolvedValueOnce({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [
        {
          errorCode: 'MessageRateExceeded',
          message: 'Rate limited',
          retryable: true,
        },
      ],
    });
    const stub = getDO('user-retry-ticket-error');
    const input = baseInput({
      userId: 'user-retry-ticket-error',
      idempotencyKey: 'k-retry-ticket-error',
    });

    const first = await stub.dispatchPush(input);
    const second = await stub.dispatchPush(input);

    expect(first).toEqual({
      kind: 'failed',
      error: 'Expo rejected 1 push ticket',
    });
    expect(second).toEqual({ kind: 'delivered', tokenCount: 1 });
    expect(sendPushNotifications).toHaveBeenCalledTimes(2);

    const stored = await runInDurableObject(stub, async (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-retry-ticket-error')
    );
    expect(stored).toMatchObject({ stage: 'delivered' });
  });

  it('accumulates bucket counts across deliveries', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-accumulate');

    await stub.dispatchPush(baseInput({ idempotencyKey: 'k-acc-1' }));
    await stub.dispatchPush(baseInput({ idempotencyKey: 'k-acc-2' }));
    await stub.dispatchPush(
      baseInput({
        idempotencyKey: 'k-acc-3',
        badge: { badgeBucket: 'conv2', delta: 1 },
      })
    );

    const buckets = await runInDurableObject(stub, async (_inst, state) => {
      const entries = await state.storage.list<number>({ prefix: 'bucket:' });
      return Array.from(entries.entries());
    });
    expect(buckets.sort()).toEqual([
      ['bucket:conv1', 2],
      ['bucket:conv2', 1],
    ]);
  });

  it('returns duplicate when the idempotency key has been seen', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-dup');
    const input = baseInput({ idempotencyKey: 'k-dup' });
    await stub.dispatchPush(input);
    const second = await stub.dispatchPush(input);
    expect(second.kind).toBe('duplicate');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
  });

  it('skips badge mutation when badge is null', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(false);
    const stub = getDO('user-no-badge');

    const result = await stub.dispatchPush(
      baseInput({ badge: null, idempotencyKey: 'k-no-badge' })
    );

    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].badge).toBeUndefined();

    const buckets = await runInDurableObject(stub, async (_inst, state) => {
      const entries = await state.storage.list<number>({ prefix: 'bucket:' });
      return Array.from(entries.keys());
    });
    expect(buckets).toEqual([]);
  });

  it('retries receipt bookkeeping without resending an accepted badge-less push', async () => {
    installDbMock({ tokens: [{ user_id: 'user-receipt-retry', token: 'tok1' }] });
    const receiptSpy = vi
      .spyOn(env.RECEIPTS_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('receipt queue unavailable'))
      .mockResolvedValueOnce(undefined);
    const stub = getDO('user-receipt-retry');
    const input = baseInput({
      userId: 'user-receipt-retry',
      badge: null,
      idempotencyKey: 'k-receipt-retry',
    });

    const firstResult = await stub.dispatchPush(input);
    const retryResult = await stub.dispatchPush(input);

    expect(firstResult).toEqual({
      kind: 'failed',
      error: 'Accepted push bookkeeping failed: notifications_receipt_enqueue_failed (Error)',
    });
    expect(retryResult).toEqual({ kind: 'duplicate' });
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(receiptSpy).toHaveBeenCalledTimes(2);
  });

  it('repairs accepted push bookkeeping from the cleanup alarm without resending', async () => {
    installDbMock({ tokens: [{ user_id: 'user-alarm-repair', token: 'tok1' }] });
    const receiptSpy = vi
      .spyOn(env.RECEIPTS_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('receipt queue unavailable'))
      .mockResolvedValueOnce(undefined);
    const stub = getDO('user-alarm-repair');

    const firstResult = await stub.dispatchPush(
      baseInput({
        userId: 'user-alarm-repair',
        badge: null,
        idempotencyKey: 'k-alarm-repair',
      })
    );
    const scheduledAlarm = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(scheduledAlarm).not.toBeNull();
    expect(scheduledAlarm ?? Infinity).toBeLessThan(Date.now() + 60_000);

    await runInDurableObject(stub, async instance => {
      await (instance as unknown as { alarm: () => Promise<void> }).alarm();
    });

    expect(firstResult.kind).toBe('failed');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(receiptSpy).toHaveBeenCalledTimes(2);
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-alarm-repair')
    );
    expect(stored).toMatchObject({ stage: 'delivered' });
  });

  it('continues accepted push bookkeeping when initial alarm scheduling fails', async () => {
    installDbMock({ tokens: [{ user_id: 'user-alarm-setup-fail', token: 'tok1' }] });
    const receiptSpy = vi.spyOn(env.RECEIPTS_QUEUE, 'send');
    const stub = getDO('user-alarm-setup-fail');

    const result = await runInDurableObject(stub, async (instance, state) => {
      // Mark legacy migration complete so the injected setAlarm failure lands on
      // the push bookkeeping path rather than the empty-source migration marker.
      await state.storage.put('meta:migrated_v1', { state: 'done' });
      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      vi.spyOn(state.storage, 'setAlarm')
        .mockRejectedValueOnce(new Error('alarm unavailable'))
        .mockImplementation(originalSetAlarm);
      return instance.dispatchPush(
        baseInput({
          userId: 'user-alarm-setup-fail',
          badge: null,
          idempotencyKey: 'k-alarm-setup-fail',
        })
      );
    });

    expect(result).toEqual({ kind: 'delivered', tokenCount: 1 });
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(receiptSpy).toHaveBeenCalledOnce();
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:k-alarm-setup-fail')
    );
    expect(stored).toMatchObject({ stage: 'delivered' });
  });

  it('reports a rejected Expo access token by its allowlisted code and status only', async () => {
    installDbMock({ tokens: [{ user_id: 'user-expo-unauthorized', token: 'tok1' }] });
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(
      Object.assign(new Error('bearer secret-access-token is not valid'), {
        code: 'UNAUTHORIZED',
        statusCode: 401,
      })
    );

    const result = await getDO('user-expo-unauthorized').dispatchPush(
      baseInput({ userId: 'user-expo-unauthorized', idempotencyKey: 'k-expo-unauthorized' })
    );

    expect(result).toEqual({
      kind: 'failed',
      error: 'notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)',
    });
  });

  it('does not write idempotency key on Expo failure', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(new Error('boom'));
    const stub = getDO('user-fail');
    const input = baseInput({ idempotencyKey: 'k-fail', badge: null });
    const first = await stub.dispatchPush(input);
    expect(first.kind).toBe('failed');
    const second = await stub.dispatchPush(input);
    expect(second.kind).not.toBe('duplicate');
  });

  it('does not re-increment the bucket when retrying after Expo failure', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(new Error('boom'));

    const stub = getDO('user-no-double');
    const input = baseInput({ idempotencyKey: 'k-no-double' });

    const first = await stub.dispatchPush(input);
    expect(first.kind).toBe('failed');

    // After the failed attempt, the bucket has already been incremented once
    // and the idem record is `pending`.
    const afterFail = await runInDurableObject(stub, (_inst, state) =>
      state.storage.get<number>('bucket:conv1')
    );
    expect(afterFail).toBe(1);

    const retry = await runInDurableObject(stub, async (instance, state) => {
      const originalGet = state.storage.get.bind(state.storage);
      let totalReads = 0;
      state.storage.get = (<T = unknown>(key: string | string[]) => {
        if (Array.isArray(key)) return originalGet<T>(key);
        if (key === 'total') totalReads++;
        return originalGet<T>(key);
      }) as typeof state.storage.get;

      const outcome = await instance.dispatchPush(input);
      return { outcome, totalReads };
    });
    expect(retry.outcome.kind).toBe('delivered');
    expect(retry.totalReads).toBe(0);

    // Bucket must not be incremented twice across the retry — the first
    // attempt's `pending` marker gates the second increment out.
    const afterRetry = await runInDurableObject(stub, (_inst, state) =>
      state.storage.get<number>('bucket:conv1')
    );
    expect(afterRetry).toBe(1);
  });

  it('schedules cleanup when writing the pending marker (failed send)', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(new Error('boom'));
    const stub = getDO('user-pending-alarm');
    // Mark legacy migration complete so the cleanup alarm must come from the
    // pending push marker rather than the empty-source migration path.
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put('meta:migrated_v1', { state: 'done' });
    });

    const result = await stub.dispatchPush(baseInput({ idempotencyKey: 'k-pending-alarm' }));
    expect(result.kind).toBe('failed');
    // Even though delivery failed, an alarm must be set so the orphan
    // `pending` record gets pruned after IDEM_TTL_MS.
    const alarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it('reschedules cleanup for younger records when alarm fires', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    const stub = getDO('user-reschedule');

    const now = Date.now();
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put('idem:old', { stage: 'delivered', ts: now - 2 * 60 * 60 * 1000 });
      await state.storage.put('idem:new', { stage: 'delivered', ts: now - 30 * 60 * 1000 });
    });

    await runInDurableObject(stub, async inst => {
      await (inst as unknown as { alarm: () => Promise<void> }).alarm();
    });

    const remaining = await runInDurableObject(stub, async (_inst, state) => {
      const entries = await state.storage.list({ prefix: 'idem:' });
      return Array.from(entries.keys());
    });
    expect(remaining).toEqual(['idem:new']);

    const alarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    // Should be rescheduled for the younger record's expiry, not "1h from now".
    const expectedExpiry = now - 30 * 60 * 1000 + 60 * 60 * 1000;
    expect(alarm).toBe(expectedExpiry);
  });

  it('does not reset the alarm on every successful send', async () => {
    installDbMock({ tokens: [{ user_id: 'u', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-alarm');

    await stub.dispatchPush(baseInput({ idempotencyKey: 'k-alarm-1' }));
    const firstAlarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(firstAlarm).not.toBeNull();

    // Advance Date.now so a naive setAlarm would push the alarm forward.
    const realNow = Date.now;
    try {
      vi.spyOn(Date, 'now').mockImplementation(() => realNow.call(Date) + 60_000);
      await stub.dispatchPush(baseInput({ idempotencyKey: 'k-alarm-2' }));
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    const secondAlarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(secondAlarm).toBe(firstAlarm);
  });
});

describe('NotificationChannelDO.dispatchPush — agent rate limit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    setPushSinkModeForTesting(undefined);
  });

  afterEach(() => {
    setPushSinkModeForTesting(undefined);
  });

  const agentInput = (
    over: Partial<DispatchPushInput> = {},
    idemSuffix = ''
  ): DispatchPushInput => ({
    userId: 'user-rl',
    presenceContext: null,
    idempotencyKey: `agent-notification:ses_xyz:n${idemSuffix}`,
    badge: null,
    push: {
      title: 'T',
      body: 'B',
      data: { type: 'cloud_agent_session', cliSessionId: 'ses_xyz' },
      sound: 'default',
      priority: 'high',
    },
    rateLimit: { key: 'agent:ses_xyz', limit: 5, windowSeconds: 600 },
    ...over,
  });

  it('allows 5 attempts and suppresses the 6th within the window', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-rl-window');

    for (let i = 1; i <= 5; i++) {
      const result = await stub.dispatchPush(agentInput({}, String(i)));
      expect(result.kind).toBe('delivered');
    }
    const sixth = await stub.dispatchPush(agentInput({}, '6'));
    expect(sixth.kind).toBe('suppressed_rate_limit');
    expect(sendPushNotifications).toHaveBeenCalledTimes(5);
  });

  it('prunes timestamps older than the window and re-allows attempts', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl-prune', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-rl-prune');

    const realNow = Date.now;
    try {
      // Fill the 5-slot window at t=0.
      for (let i = 1; i <= 5; i++) {
        const result = await stub.dispatchPush(agentInput({}, String(i)));
        expect(result.kind).toBe('delivered');
      }
      const sixth = await stub.dispatchPush(agentInput({}, '6'));
      expect(sixth.kind).toBe('suppressed_rate_limit');

      // Jump past the 600s window. Prune-on-read should re-allow the next
      // attempt without needing the alarm GC sweep to have fired.
      vi.spyOn(Date, 'now').mockImplementation(() => realNow.call(Date) + 601 * 1000);
      const afterWindow = await stub.dispatchPush(agentInput({}, '7'));
      expect(afterWindow.kind).toBe('delivered');
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('records the idempotency key with suppressed_rate_limit so replays dedup', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl-dedup', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-rl-dedup');
    const input = agentInput({}, 'rl-dedup');

    for (let i = 1; i <= 5; i++) {
      await stub.dispatchPush(agentInput({}, `filler-${i}`));
    }
    const first = await stub.dispatchPush(input);
    expect(first.kind).toBe('suppressed_rate_limit');
    const replay = await stub.dispatchPush(input);
    expect(replay.kind).toBe('duplicate');
    expect(sendPushNotifications).toHaveBeenCalledTimes(5);

    const stored = await runInDurableObject(stub, (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>('idem:agent-notification:ses_xyz:nrl-dedup')
    );
    expect(stored).toMatchObject({ stage: 'suppressed_rate_limit' });
  });

  it('a duplicate attempt does not consume rate-limit quota', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl-dup', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-rl-dup');
    const input = agentInput({}, 'dup');

    const first = await stub.dispatchPush(input);
    expect(first.kind).toBe('delivered');
    const replay = await stub.dispatchPush(input);
    expect(replay.kind).toBe('duplicate');

    // 4 more distinct attempts should still fit; the 6th is suppressed.
    for (let i = 1; i <= 4; i++) {
      const result = await stub.dispatchPush(agentInput({}, `extra-${i}`));
      expect(result.kind).toBe('delivered');
    }
    const sixth = await stub.dispatchPush(agentInput({}, 'sixth'));
    expect(sixth.kind).toBe('suppressed_rate_limit');
  });

  it('does not re-consume a rate-limit slot when retrying a failed no-badge agent notification', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(new Error('send failed'));
    const stub = getDO('user-rl-retry');
    const input = agentInput({}, 'retry');

    const first = await stub.dispatchPush(input);
    expect(first.kind).toBe('failed');

    // The failed attempt should have left the idempotency key as `pending`
    // and consumed exactly one rate-limit slot.
    const storedAfterFirst = await runInDurableObject(stub, async (_inst, state) => ({
      idem: await state.storage.get<{ stage: string }>(`idem:${input.idempotencyKey}`),
      rl: await state.storage.get<{ timestamps: number[] }>(`rl:${input.rateLimit?.key}`),
    }));
    expect(storedAfterFirst.idem).toMatchObject({ stage: 'pending' });
    expect(storedAfterFirst.rl?.timestamps).toHaveLength(1);

    const retry = await stub.dispatchPush(input);
    expect(retry.kind).toBe('delivered');

    // The retry should not have consumed another slot.
    const rlAfterRetry = await runInDurableObject(stub, async (_inst, state) =>
      state.storage.get<{ timestamps: number[] }>(`rl:${input.rateLimit?.key}`)
    );
    expect(rlAfterRetry?.timestamps).toHaveLength(1);

    // A fresh notification id for the same session window should consume.
    const fresh = await stub.dispatchPush(agentInput({}, 'fresh'));
    expect(fresh.kind).toBe('delivered');
    const rlAfterFresh = await runInDurableObject(stub, async (_inst, state) =>
      state.storage.get<{ timestamps: number[] }>(`rl:${input.rateLimit?.key}`)
    );
    expect(rlAfterFresh?.timestamps).toHaveLength(2);
  });

  it('a presence-suppressed attempt does not consume rate-limit quota', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl-pres', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(true);
    const stub = getDO('user-rl-pres');
    const presInput = {
      ...agentInput({}, 'pres'),
      presenceContext: '/presence/cli-session/ses_xyz',
    };

    const first = await stub.dispatchPush(presInput);
    expect(first.kind).toBe('suppressed_presence');

    // 5 more attempts that bypass presence should all be allowed; the
    // presence-suppressed attempt never consumed quota.
    for (let i = 1; i <= 5; i++) {
      const result = await stub.dispatchPush(agentInput({}, `npr-${i}`));
      expect(result.kind).toBe('delivered');
    }
    expect(sendPushNotifications).toHaveBeenCalledTimes(5);
  });

  it('writing an rl: record ensures a cleanup alarm exists and reschedules while unexpired', async () => {
    installDbMock({ tokens: [{ user_id: 'user-rl-alarm', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-rl-alarm');

    const firstAlarmBefore = await runInDurableObject(stub, (_inst, state) =>
      state.storage.getAlarm()
    );
    expect(firstAlarmBefore).toBeNull();

    await stub.dispatchPush(agentInput({}, '1'));
    const firstAlarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(firstAlarm).not.toBeNull();

    // Subsequent writes inside the window must not advance the alarm.
    const realNow = Date.now;
    try {
      vi.spyOn(Date, 'now').mockImplementation(() => realNow.call(Date) + 60_000);
      await stub.dispatchPush(agentInput({}, '2'));
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    const secondAlarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(secondAlarm).toBe(firstAlarm);
  });

  it('the alarm GC sweep deletes expired rl: records and reschedules for the earliest unexpired one', async () => {
    const stub = getDO('user-rl-gc');
    const now = Date.now();

    await runInDurableObject(stub, async (_inst, state) => {
      // Expired rl record (expiresAt in the past)
      await state.storage.put('rl:agent:ses_old', {
        expiresAt: now - 1_000,
        timestamps: [now - 700_000],
      });
      // Unexpired rl record (expiresAt in the future)
      await state.storage.put('rl:agent:ses_fresh', {
        expiresAt: now + 60_000,
        timestamps: [now],
      });
      // Expired idem record to confirm GC still touches it
      await state.storage.put('idem:old', { stage: 'delivered', ts: now - 2 * 60 * 60 * 1000 });
    });

    await runInDurableObject(stub, async inst => {
      await (inst as unknown as { alarm: () => Promise<void> }).alarm();
    });

    const remaining = await runInDurableObject(stub, async (_inst, state) => {
      const rl = await state.storage.list({ prefix: 'rl:' });
      const idem = await state.storage.list({ prefix: 'idem:' });
      return { rlKeys: Array.from(rl.keys()), idemKeys: Array.from(idem.keys()) };
    });
    expect(remaining.rlKeys).toEqual(['rl:agent:ses_fresh']);
    expect(remaining.idemKeys).toEqual([]);

    const alarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(alarm).toBe(now + 60_000);
  });

  it('skips the rate-limit check entirely when no rateLimit is set on the input', async () => {
    installDbMock({ tokens: [{ user_id: 'user-no-rl', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-no-rl');
    const input = baseInput({ userId: 'user-no-rl', idempotencyKey: 'no-rl-1' });
    delete (input as Partial<DispatchPushInput>).rateLimit;

    for (let i = 0; i < 6; i++) {
      const result = await stub.dispatchPush({ ...input, idempotencyKey: `no-rl-${i + 1}` });
      expect(result.kind).toBe('delivered');
    }
    expect(sendPushNotifications).toHaveBeenCalledTimes(6);
  });
});

describe('NotificationChannelDO.dispatchPush — local push sink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
  });

  afterEach(() => {
    setPushSinkModeForTesting(undefined);
  });

  it('is off by default (PUSH_SINK_MODE unset) and calls the real Expo path', async () => {
    setPushSinkModeForTesting(undefined);
    installDbMock({ tokens: [{ user_id: 'user-sink-off', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-sink-off');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await stub.dispatchPush(
      baseInput({ userId: 'user-sink-off', idempotencyKey: 'sink-off-1' })
    );
    expect(result.kind).toBe('delivered');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(logSpy.mock.calls.some(call => call[0] === 'agent_push_sink_payload')).toBe(false);
    logSpy.mockRestore();
  });

  it('in sink mode, records the redacted payload, returns delivered, and skips Expo entirely', async () => {
    setPushSinkModeForTesting('log');
    installDbMock({ tokens: [{ user_id: 'user-sink-on', token: 'tok-real' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-sink-on');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const idemKey = 'agent-notification:ses_sink:n-sink-1';

    const result = await stub.dispatchPush({
      userId: 'user-sink-on',
      presenceContext: null,
      idempotencyKey: idemKey,
      badge: null,
      push: {
        title: 'My title',
        body: 'My body',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_sink' },
        sound: 'default',
        priority: 'high',
      },
    });

    expect(result.kind).toBe('delivered');
    expect(sendPushNotifications).not.toHaveBeenCalled();

    const sinkCall = logSpy.mock.calls.find(call => call[0] === 'agent_push_sink_payload');
    expect(sinkCall).toBeDefined();
    const payload = sinkCall?.[1] as {
      idempotencyKey: string;
      payload: {
        titleLength: number;
        bodyLength: number;
        dataKeys: string[];
        dataType: unknown;
        sound: string | null;
        priority: string;
        channelId: string;
        interruptionLevel: string;
        mutableContent: boolean;
        previews: string;
      };
      to: string;
    };
    expect(payload.idempotencyKey).toBe(idemKey);
    // Content-free: sizes + key names + discriminator, never the values.
    expect(payload.payload).toEqual({
      titleLength: 'My title'.length,
      bodyLength: 'My body'.length,
      dataKeys: ['cliSessionId', 'type'],
      dataType: 'cloud_agent_session',
      sound: 'default',
      priority: 'high',
      channelId: 'agent-progress',
      interruptionLevel: 'active',
      mutableContent: true,
      previews: 'generic',
    });
    expect(payload.to).toBe('<redacted>');
    // Neither the device token nor the user/agent-controlled content may appear.
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('tok-real');
    expect(serialized).not.toContain('ExponentPushToken');
    // User/agent-controlled content values must never appear (identifiers such
    // as the idempotency key are fine and intentionally retained for tracing).
    expect(serialized).not.toContain('My title');
    expect(serialized).not.toContain('My body');

    // No receipt work created.
    expect(env.RECEIPTS_QUEUE.send).not.toHaveBeenCalled();

    // Terminal `delivered` idem state + cleanup alarm scheduled.
    const stored = await runInDurableObject(stub, (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>(`idem:${idemKey}`)
    );
    expect(stored).toMatchObject({ stage: 'delivered' });
    const alarm = await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();

    logSpy.mockRestore();
  });

  it('in sink mode with no tokens, returns no_tokens and does not reach the sink', async () => {
    setPushSinkModeForTesting('log');
    installDbMock({ tokens: [] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-sink-no-tokens');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const idemKey = 'agent-notification:ses_no_tokens:n-1';

    const result = await stub.dispatchPush({
      userId: 'user-sink-no-tokens',
      presenceContext: null,
      idempotencyKey: idemKey,
      badge: null,
      push: {
        title: 'T',
        body: 'B',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_no_tokens' },
        sound: 'default',
        priority: 'high',
      },
    });

    expect(result.kind).toBe('no_tokens');
    expect(logSpy.mock.calls.some(call => call[0] === 'agent_push_sink_payload')).toBe(false);
    expect(sendPushNotifications).not.toHaveBeenCalled();

    const stored = await runInDurableObject(stub, (_inst, state) =>
      state.storage.get<{ stage: string; ts: number }>(`idem:${idemKey}`)
    );
    expect(stored).toMatchObject({ stage: 'no_tokens' });

    logSpy.mockRestore();
  });

  it('in sink mode, replays return duplicate (terminal state)', async () => {
    setPushSinkModeForTesting('log');
    installDbMock({ tokens: [{ user_id: 'user-sink-replay', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    const stub = getDO('user-sink-replay');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const input: DispatchPushInput = {
      userId: 'user-sink-replay',
      presenceContext: null,
      idempotencyKey: 'agent-notification:ses_replay:n-1',
      badge: null,
      push: {
        title: 'T',
        body: 'B',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_replay' },
        sound: 'default',
        priority: 'high',
      },
    };
    const first = await stub.dispatchPush(input);
    expect(first.kind).toBe('delivered');
    const replay = await stub.dispatchPush(input);
    expect(replay.kind).toBe('duplicate');
    logSpy.mockRestore();
  });

  it('presence suppression still applies in sink mode', async () => {
    setPushSinkModeForTesting('log');
    installDbMock({ tokens: [{ user_id: 'user-sink-pres', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(true);
    const stub = getDO('user-sink-pres');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await stub.dispatchPush({
      userId: 'user-sink-pres',
      presenceContext: '/presence/cli-session/ses_pres',
      idempotencyKey: 'agent-notification:ses_pres:n-1',
      badge: null,
      push: {
        title: 'T',
        body: 'B',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_pres' },
        sound: 'default',
        priority: 'high',
      },
    });
    expect(result.kind).toBe('suppressed_presence');
    expect(logSpy.mock.calls.some(call => call[0] === 'agent_push_sink_payload')).toBe(false);
    logSpy.mockRestore();
  });

  it('does not double-send when the same key is dispatched concurrently (in-flight claim)', async () => {
    installDbMock({ tokens: [{ user_id: 'user-concurrent', token: 'tok1' }] });
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);

    // Hold the first Expo send open so a concurrent replay of the same key
    // interleaves while the first attempt is mid-flight — i.e. after it wrote
    // its `pending` marker but before it recorded a terminal state. Without the
    // in-flight claim the replay would read `pending`, treat it as a reusable
    // retry slot, and submit a second OS push.
    let releaseExpo: () => void = () => undefined;
    const expoGate = new Promise<void>(resolve => {
      releaseExpo = resolve;
    });
    vi.mocked(sendPushNotifications).mockImplementationOnce(async () => {
      await expoGate;
      return {
        ticketTokenPairs: [{ ticketId: 't1', token: 'tok1' }],
        staleTokens: [],
        ticketErrors: [],
      };
    });

    const stub = getDO('user-concurrent');
    const input: DispatchPushInput = {
      userId: 'user-concurrent',
      presenceContext: null,
      idempotencyKey: 'agent-notification:ses_cc:n-cc',
      badge: null,
      push: {
        title: 'T',
        body: 'B',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_cc' },
        sound: 'default',
        priority: 'high',
      },
    };

    const [first, second] = await runInDurableObject(stub, async instance => {
      const p1 = instance.dispatchPush(input);
      // Let p1 progress to the awaiting-Expo point before the replay enters.
      await new Promise(resolve => setTimeout(resolve, 0));
      const p2 = instance.dispatchPush(input);
      releaseExpo();
      return Promise.all([p1, p2]);
    });

    expect([first.kind, second.kind].sort()).toEqual(['delivered', 'duplicate']);
    // The core guarantee: exactly one OS push submission for the key.
    expect(sendPushNotifications).toHaveBeenCalledTimes(1);
  });
});

describe('NotificationChannelDO preview mode and channel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
  });

  it.each([
    { attentionKind: 'permission', prUrl: undefined, categoryId: 'kilo-needs-input:permission' },
    {
      attentionKind: 'question',
      prUrl: 'https://github.com/org/repo/pull/7',
      categoryId: 'kilo-needs-input:question-pr',
    },
    { attentionKind: undefined, prUrl: undefined, categoryId: 'kilo-needs-input:unknown' },
  ] as const)(
    'preserves $categoryId actions alongside needs-input routing and Focus metadata',
    async ({ attentionKind, prUrl, categoryId }) => {
      installDbMock({
        tokens: [
          { user_id: 'user-actions', token: 'tok-unknown', app_version: null },
          { user_id: 'user-actions', token: 'tok-legacy', app_version: '1.0.11' },
          { user_id: 'user-actions', token: 'tok-current', app_version: '1.0.12' },
        ],
      });
      const data = {
        type: 'cloud_agent_session',
        cliSessionId: 'ses_actions',
        category: 'attention',
        ...(attentionKind && { attentionKind }),
        ...(prUrl && { prUrl }),
      } as const;
      const result = await getDO(`user-actions-${categoryId}`).dispatchPush(
        baseInput({
          userId: 'user-actions',
          idempotencyKey: `k-actions-${categoryId}`,
          push: { title: 'T', body: 'B', data },
        })
      );

      expect(result.kind).toBe('delivered');
      const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
      expect(messages).toHaveLength(3);
      for (const message of messages) {
        expect(message).toMatchObject({ categoryId, interruptionLevel: 'time-sensitive', data });
        expect(message.mutableContent).toBeUndefined();
      }
      expect(messages.find(message => message.to === 'tok-unknown')).not.toHaveProperty(
        'channelId'
      );
      expect(messages.find(message => message.to === 'tok-legacy')?.channelId).toBe('agent');
      expect(messages.find(message => message.to === 'tok-current')?.channelId).toBe('needs-input');
    }
  );

  it('routes a status push to the agent-progress channel with an active level', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-status', token: 'tok-status', app_version: '1.0.12' }],
    });
    const stub = getDO('user-status');
    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-status',
        idempotencyKey: 'k-status',
        push: {
          title: 'T',
          body: 'B',
          // No `category` is a status update, not a question for the user.
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_status' },
          sound: 'default',
          priority: 'high',
        },
      })
    );
    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0]?.channelId).toBe('agent-progress');
    expect(messages[0]?.interruptionLevel).toBe('active');
    // Progress is the only kind the per-Focus filter can drop, so only it
    // carries mutable-content for the notification service extension.
    expect(messages[0]?.mutableContent).toBe(true);
    expect(messages[0]?.categoryId).toBeUndefined();
    // The push reaches Expo with the iOS thread the OS stacks it into.
    expect(messages[0]?.threadId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('keeps each account session in its own iOS thread and attention out of every thread', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-thread', token: 'tok-thread', app_version: '1.0.16' }],
    });

    async function dispatchThreaded(
      userId: string,
      cliSessionId: string,
      options: { category?: 'status' | 'attention'; attempt?: number } = {}
    ) {
      vi.mocked(sendPushNotifications).mockClear();
      const category = options.category;
      const label = `${userId}-${cliSessionId}-${category ?? 'default'}-${options.attempt ?? 1}`;
      const result = await getDO(label).dispatchPush(
        baseInput({
          userId,
          idempotencyKey: `k-thread-${label}`,
          push: {
            title: 'T',
            body: 'B',
            data: {
              type: 'cloud_agent_session',
              cliSessionId,
              ...(category === undefined ? {} : { category }),
            },
            sound: 'default',
            priority: 'high',
          },
        })
      );
      expect(result.kind).toBe('delivered');
      const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
      return messages[0];
    }

    const first = await dispatchThreaded('user-thread', 'ses_thread');
    const repeated = await dispatchThreaded('user-thread', 'ses_thread', { attempt: 2 });
    const otherSession = await dispatchThreaded('user-thread', 'ses_thread_2');
    const otherAccount = await dispatchThreaded('user-thread-2', 'ses_thread');
    const attention = await dispatchThreaded('user-thread', 'ses_thread', {
      category: 'attention',
    });

    expect(repeated?.threadId).toBe(first?.threadId);
    expect(otherSession?.threadId).not.toBe(first?.threadId);
    expect(otherAccount?.threadId).not.toBe(first?.threadId);
    // A raise keeps its actions and never joins a progress group.
    expect(attention?.threadId).toBeUndefined();
    expect(attention?.categoryId).toBe('kilo-needs-input:unknown');
  });

  it('leaves a non-agent push active while keeping its own channel', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-nonagent', token: 'tok-nonagent', app_version: '1.0.11' }],
    });
    const stub = getDO('user-nonagent');
    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-nonagent',
        idempotencyKey: 'k-nonagent',
        push: {
          title: 'T',
          body: 'B',
          data: { type: 'low_balance', organizationId: 'org1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );
    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0]?.channelId).toBe('balance');
    // Only needs-input is time-sensitive; every other kind stays active.
    expect(messages[0]?.interruptionLevel).toBe('active');
    // Only a progress agent push can be dropped per Focus; this one has no
    // agent kind at all.
    expect(messages[0]?.mutableContent).toBeUndefined();
  });

  it('omits channelId for a client that cannot have created the channel', async () => {
    installDbMock({
      tokens: [
        { user_id: 'user-chan-old', token: 'tok-old', app_version: null },
        { user_id: 'user-chan-old', token: 'tok-split', app_version: '1.0.10' },
        { user_id: 'user-chan-old', token: 'tok-new', app_version: '1.0.12' },
      ],
    });
    const stub = getDO('user-chan-old');
    const result = await stub.dispatchPush(
      baseInput({ userId: 'user-chan-old', idempotencyKey: 'k-chan-old' })
    );
    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages).toHaveLength(3);
    const oldMessage = messages.find(m => m.to === 'tok-old');
    const splitMessage = messages.find(m => m.to === 'tok-split');
    const newMessage = messages.find(m => m.to === 'tok-new');
    // Unknown clients omit the id; known pre-split clients retain the legacy
    // agent channel they created. Only the split build creates needs-input.
    expect(oldMessage?.channelId).toBeUndefined();
    expect(splitMessage?.channelId).toBe('agent');
    expect(newMessage?.channelId).toBe('needs-input');
    // The interruption level has no older-client failure mode (unlike the
    // Android channel), so it is attached to every message.
    expect(oldMessage?.interruptionLevel).toBe('time-sensitive');
    expect(splitMessage?.interruptionLevel).toBe('time-sensitive');
    expect(newMessage?.interruptionLevel).toBe('time-sensitive');
  });

  it('keeps the pre-split channel for a non-agent push on an older client', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-old-balance', token: 'tok-old-balance', app_version: '1.0.4' }],
    });
    const stub = getDO('user-old-balance');
    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-old-balance',
        idempotencyKey: 'k-old-balance',
        push: {
          title: 'T',
          body: 'B',
          data: { type: 'low_balance', organizationId: 'org1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );
    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    // `balance` predates the split: an older client created it, so the post
    // still carries the channel id.
    expect(messages[0]?.channelId).toBe('balance');
  });

  it('keeps an agent push on the legacy channel for a token registered before the split', async () => {
    installDbMock({
      tokens: [
        { user_id: 'user-agent-old', token: 'tok-old', app_version: '1.0.10' },
        // 1.0.11 shipped before the split channels existed; its tokens must
        // keep the legacy channel too.
        { user_id: 'user-agent-old', token: 'tok-released', app_version: '1.0.11' },
        { user_id: 'user-agent-old', token: 'tok-split', app_version: '1.0.12' },
      ],
    });
    const stub = getDO('user-agent-old');
    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-agent-old',
        idempotencyKey: 'k-agent-old',
        push: {
          title: 'T',
          body: 'B',
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'attention' },
        },
      })
    );
    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages.find(m => m.to === 'tok-old')?.channelId).toBe('agent');
    expect(messages.find(m => m.to === 'tok-released')?.channelId).toBe('agent');
    expect(messages.find(m => m.to === 'tok-split')?.channelId).toBe('needs-input');
  });

  it('keeps ordinary progress on the legacy channel for a token registered before the split', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-agent-progress', token: 'tok-old', app_version: '1.0.10' }],
    });
    const stub = getDO('user-agent-progress');
    await stub.dispatchPush(
      baseInput({
        userId: 'user-agent-progress',
        idempotencyKey: 'k-agent-progress',
        push: {
          title: 'T',
          body: 'B',
          data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'status' },
        },
      })
    );
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].channelId).toBe('agent');
  });

  it('substitutes generic content when previews is generic', async () => {
    installDbMock({ tokens: [{ user_id: 'user-generic', token: 'tok1' }], previews: 'generic' });
    const stub = getDO('user-generic');
    await stub.dispatchPush(baseInput({ userId: 'user-generic', idempotencyKey: 'k-generic' }));
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('Kilo');
    expect(messages[0].title).not.toBe('T');
    expect(messages[0].body).not.toBe('B');
  });

  it('passes through full content when previews is full', async () => {
    installDbMock({ tokens: [{ user_id: 'user-full', token: 'tok1' }], previews: 'full' });
    const stub = getDO('user-full');
    await stub.dispatchPush(baseInput({ userId: 'user-full', idempotencyKey: 'k-full' }));
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('T');
    expect(messages[0].body).toBe('B');
  });

  it('substitutes generic content when the preference read throws', async () => {
    installDbMock({ tokens: [{ user_id: 'user-throw', token: 'tok1' }], previewsThrows: true });
    const stub = getDO('user-throw');
    await stub.dispatchPush(baseInput({ userId: 'user-throw', idempotencyKey: 'k-throw' }));
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('Kilo');
    expect(messages[0].body).not.toBe('B');
  });
});

describe('NotificationChannelDO per-token locale translation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
  });

  it('translates title and body per token locale when i18nKey is present', async () => {
    installDbMock({
      tokens: [
        { user_id: 'user-locale', token: 'tok-es', locale: 'es' },
        { user_id: 'user-locale', token: 'tok-en', locale: 'en' },
      ],
      previews: 'full',
    });
    const stub = getDO('user-locale');
    const result = await stub.dispatchPush(
      baseInput({
        userId: 'user-locale',
        idempotencyKey: 'k-locale',
        push: {
          title: 'Low balance alert',
          body: 'Acme Corp balance fell below $10',
          i18nKey: 'internal.lowBalance',
          i18nParams: { organizationName: 'Acme Corp', minimumBalanceUsd: '10' },
          data: { type: 'low_balance', organizationId: 'org-1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );
    expect(result.kind).toBe('delivered');
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    const esMessage = messages.find(m => m.to === 'tok-es');
    const enMessage = messages.find(m => m.to === 'tok-en');
    expect(esMessage?.title).toBe('Alerta de saldo bajo');
    expect(esMessage?.body).toBe('El saldo de Acme Corp cayó por debajo de $10');
    expect(enMessage?.title).toBe('Low balance alert');
    expect(enMessage?.body).toBe('Acme Corp balance fell below $10');
    expect(esMessage?.title).not.toBe(enMessage?.title);
  });

  it('reads the shared body entry of a security finding push in the token language', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-security', token: 'tok-security', locale: 'es' }],
      previews: 'full',
    });
    const stub = getDO('user-security');
    await stub.dispatchPush(
      baseInput({
        userId: 'user-security',
        idempotencyKey: 'k-security',
        push: {
          title: 'SLA warning',
          body: 'XSS in admin in acme/api',
          i18nKey: 'internal.securityFindingSlaWarning',
          i18nParams: {
            severity: 'high',
            findingTitle: 'XSS in admin',
            repoFullName: 'acme/api',
          },
          data: { type: 'security_finding', findingId: 'finding-1', scope: 'org-1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );

    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('Aviso de SLA');
    expect(messages[0].body).toBe('XSS in admin en acme/api');
    expect(messages[0].title).not.toBe('SLA warning');
    expect(messages[0].body).not.toBe('XSS in admin in acme/api');
  });

  it('translates a finding severity in a pt-BR token', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-severity', token: 'tok-severity', locale: 'pt-BR' }],
      previews: 'full',
    });
    const stub = getDO('user-severity');
    await stub.dispatchPush(
      baseInput({
        userId: 'user-severity',
        idempotencyKey: 'k-severity',
        push: {
          title: 'New security finding (high)',
          body: 'XSS in admin in acme/api',
          i18nKey: 'internal.securityFindingNew',
          i18nParams: {
            severity: 'high',
            findingTitle: 'XSS in admin',
            repoFullName: 'acme/api',
          },
          data: { type: 'security_finding', findingId: 'finding-2', scope: 'org-1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );

    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('Novo achado de segurança (Nível alto)');
    expect(messages[0].body).toBe('XSS in admin em acme/api');
  });

  it('treats a null locale as English', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-null-locale', token: 'tok-null', locale: null }],
      previews: 'full',
    });
    const stub = getDO('user-null-locale');
    await stub.dispatchPush(
      baseInput({
        userId: 'user-null-locale',
        idempotencyKey: 'k-null-locale',
        push: {
          title: 'Low balance alert',
          body: 'Acme Corp balance fell below $10',
          i18nKey: 'internal.lowBalance',
          i18nParams: { organizationName: 'Acme Corp', minimumBalanceUsd: '10' },
          data: { type: 'low_balance', organizationId: 'org-1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('Low balance alert');
    expect(messages[0].body).toBe('Acme Corp balance fell below $10');
  });

  it('uses raw title/body when the payload has no i18nKey', async () => {
    installDbMock({
      tokens: [{ user_id: 'user-raw', token: 'tok-raw', locale: 'es' }],
      previews: 'full',
    });
    const stub = getDO('user-raw');
    await stub.dispatchPush(
      baseInput({
        userId: 'user-raw',
        idempotencyKey: 'k-raw',
        push: {
          title: 'My raw title',
          body: 'My raw body',
          data: { type: 'low_balance', organizationId: 'org-1' },
          sound: 'default',
          priority: 'high',
        },
      })
    );
    const [[messages]] = vi.mocked(sendPushNotifications).mock.calls;
    expect(messages[0].title).toBe('My raw title');
    expect(messages[0].body).toBe('My raw body');
  });
});

describe('NotificationChannelDO morning briefing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    setPushSinkModeForTesting('off');
  });

  afterEach(() => {
    setPushSinkModeForTesting(undefined);
  });

  function briefingInput(userId: string): DispatchPushInput {
    return baseInput({
      userId,
      presenceContext: null,
      badge: null,
      idempotencyKey: 'agent-briefing:2026-10-15',
      agentBriefing: {
        localDate: '2026-10-15',
        expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
      },
      push: {
        title: 'Private report title must never appear',
        body: 'Private report body must never appear',
        data: { type: 'agent_briefing', url: '/agent-briefing' },
      },
    });
  }

  function eligibleState(): DbState {
    return {
      tokens: [{ user_id: 'user', token: 'tok1', locale: 'es', app_version: '1.0.12' }],
      previews: 'full',
      briefingEnabled: true,
      briefingReports: [
        {
          facts: { scorecard: { sessions: 1 } },
          morningEndAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
        },
      ],
    };
  }

  it.each([undefined, false])(
    'requires explicit briefing opt-in, not default-on preferences: %s',
    async enabled => {
      installDbMock({ ...eligibleState(), briefingEnabled: enabled });
      const result = await getDO(`briefing-opt-in-${enabled}`).dispatchPush(
        briefingInput(`briefing-opt-in-${enabled}`)
      );
      expect(result.kind).toBe('suppressed_preference');
      expect(sendPushNotifications).not.toHaveBeenCalled();
    }
  );

  it('fails closed on a live preference read failure', async () => {
    installDbMock({ ...eligibleState(), briefingReadThrows: true });
    const result = await getDO('briefing-read-failure').dispatchPush(
      briefingInput('briefing-read-failure')
    );
    expect(result.kind).toBe('failed');
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it('requires a currently accessible published nonempty report', async () => {
    installDbMock({ ...eligibleState(), briefingReports: [] });
    const result = await getDO('briefing-no-access').dispatchPush(
      briefingInput('briefing-no-access')
    );
    expect(result.kind).toBe('suppressed_access');
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it.each([{}, { scorecard: { sessions: 0 } }, { scorecard: { sessions: '1' } }])(
    'does not notify for empty or malformed persisted facts: %j',
    async facts => {
      const state = eligibleState();
      state.briefingReports = [
        {
          facts,
          morningEndAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ];
      installDbMock(state);
      expect(
        (
          await getDO(`briefing-empty-${JSON.stringify(facts)}`).dispatchPush(
            briefingInput(`briefing-empty-${JSON.stringify(facts)}`)
          )
        ).kind
      ).toBe('suppressed_access');
      expect(sendPushNotifications).not.toHaveBeenCalled();
    }
  );

  it('suppresses when expiry has passed, including a later retry', async () => {
    installDbMock(eligibleState());
    const input = briefingInput('briefing-expired');
    input.agentBriefing = {
      localDate: '2026-10-15',
      expiresAt: new Date(Date.now() - 1).toISOString(),
    };
    expect((await getDO('briefing-expired').dispatchPush(input)).kind).toBe('suppressed_expired');
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it('suppresses if the morning ends during the live report read', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const state = eligibleState();
      const input = briefingInput('briefing-expires-during-read');
      state.onBriefingReportRead = () => {
        now += 5 * 60 * 60 * 1000;
      };
      installDbMock(state);
      const result = await getDO('briefing-expires-during-read').dispatchPush(input);
      expect(result.kind).toBe('suppressed_expired');
      expect(sendPushNotifications).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('rechecks opt-in after token and credential lookups, immediately before sending', async () => {
    const state = eligibleState();
    installDbMock(state);
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockImplementation(async () => {
      state.briefingEnabled = false;
      return 'test-token';
    });
    const result = await getDO('briefing-opted-out-during-send').dispatchPush(
      briefingInput('briefing-opted-out-during-send')
    );
    expect(result.kind).toBe('suppressed_preference');
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it('rechecks live eligibility for Expo chunks and retry attempts', async () => {
    const state = eligibleState();
    installDbMock(state);
    vi.mocked(sendPushNotifications).mockImplementationOnce(
      async (_messages, _accessToken, isCurrent) => {
        state.briefingEnabled = false;
        expect(isCurrent).toBeTypeOf('function');
        expect(await isCurrent?.()).toBe(false);
        return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
      }
    );
    const result = await getDO('briefing-stopped-at-expo').dispatchPush(
      briefingInput('briefing-stopped-at-expo')
    );
    expect(result.kind).toBe('suppressed_preference');
  });

  it('uses localized generic copy even with full previews and only routes to the report list', async () => {
    installDbMock(eligibleState());
    const result = await getDO('briefing-localized').dispatchPush(
      briefingInput('briefing-localized')
    );
    expect(result.kind).toBe('delivered');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    const [messages] = vi.mocked(sendPushNotifications).mock.calls[0] ?? [];
    expect(messages?.[0]).toMatchObject({
      title: 'Kilo',
      data: { type: 'agent_briefing', url: '/agent-briefing' },
      channelId: 'agent-progress',
      interruptionLevel: 'active',
    });
    expect(messages?.[0]?.expiration).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(messages?.[0]?.body).not.toContain('Private report');
    expect(messages?.[0]?.body).not.toBe('Active agents have an update');
    expect(messages?.[0]?.body?.length).toBeGreaterThan(0);
  });

  it('gives an English briefing token its own generic body, not the active-agents one', async () => {
    installDbMock({
      ...eligibleState(),
      tokens: [{ user_id: 'user', token: 'tok1', locale: 'en', app_version: '1.0.12' }],
    });
    const result = await getDO('briefing-english-copy').dispatchPush(
      briefingInput('briefing-english-copy')
    );
    expect(result.kind).toBe('delivered');
    const [messages] = vi.mocked(sendPushNotifications).mock.calls[0] ?? [];
    expect(messages?.[0]).toMatchObject({
      title: 'Kilo',
      body: 'Your agent brief is ready',
    });
    expect(messages?.[0]?.body).not.toBe('Active agents have an update');
  });

  it('keeps user/date dedup across later context publications, summary attachments, and cleanup', async () => {
    installDbMock(eligibleState());
    const stub = getDO('briefing-one-per-morning');
    const input = briefingInput('briefing-one-per-morning');
    expect((await stub.dispatchPush(input)).kind).toBe('delivered');
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put(`idem:${input.idempotencyKey}`, {
        stage: 'delivered',
        ts: Date.now() - 2 * 60 * 60 * 1000,
      });
      const channel = instance as NotificationChannelDO;
      await channel.alarm();
    });
    expect((await stub.dispatchPush(input)).kind).toBe('duplicate');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
  });

  it('reclaims briefing dedup records after their extended retention', async () => {
    installDbMock(eligibleState());
    const stub = getDO('briefing-dedup-cleanup');
    const key = 'idem:agent-briefing:2026-10-12';
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put(key, { stage: 'delivered', ts: Date.now() - 49 * 60 * 60 * 1000 });
      const channel = instance as NotificationChannelDO;
      await channel.alarm();
    });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get(key))
    ).toBeUndefined();
  });
});

describe('NotificationChannelDO.dispatchPush — notification history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setPushSinkModeForTesting(undefined);
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
  });

  afterEach(() => {
    setPushSinkModeForTesting(undefined);
  });

  const historyPush = (idempotencyKey: string): DispatchPushInput =>
    baseInput({
      presenceContext: null,
      badge: null,
      idempotencyKey,
      push: {
        title: 'Fallback title',
        body: 'Fallback body',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'status' },
        i18nKey: 'agentSession.notification',
        i18nParams: { sessionTitle: 'Private session', message: 'Finished' },
      },
    });

  it('writes one row carrying the row content for an accepted dispatch', async () => {
    const state: DbState = { tokens: [{ user_id: 'user-1', token: 'tok1' }] };
    installDbMock(state);

    const input = historyPush('history-accepted');
    const result = await getDO('history-accepted').dispatchPush(input);

    expect(result.kind).toBe('delivered');
    expect(state.historyInserts).toEqual([
      {
        user_id: 'user-1',
        category: 'sessionStatus',
        push_type: 'cloud_agent_session',
        payload: input.push.data,
        i18n_key: 'agentSession.notification',
        i18n_params: { sessionTitle: 'Private session', message: 'Finished' },
        fallback_title: 'Fallback title',
        fallback_body: 'Fallback body',
        idempotency_key: 'history-accepted',
        dedupe_bucket: expect.any(Number),
      },
    ]);
  });

  it('writes no second row for a replay with the same idempotency key', async () => {
    const state: DbState = { tokens: [{ user_id: 'user-1', token: 'tok1' }] };
    installDbMock(state);
    const stub = getDO('history-replay');
    const input = historyPush('history-replay-key');

    expect((await stub.dispatchPush(input)).kind).toBe('delivered');
    expect((await stub.dispatchPush(input)).kind).toBe('duplicate');

    expect(state.historyInserts).toHaveLength(1);
  });

  it('writes no row when a presence context suppresses the push', async () => {
    const state: DbState = { tokens: [{ user_id: 'user-1', token: 'tok1' }] };
    installDbMock(state);
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValueOnce(true);

    const result = await getDO('history-presence').dispatchPush({
      ...historyPush('history-presence-key'),
      presenceContext: '/presence/sb1/conv1',
    });

    expect(result.kind).toBe('suppressed_presence');
    expect(state.historyInserts ?? []).toHaveLength(0);
  });

  it('writes no row when the account has no device token', async () => {
    const state: DbState = { tokens: [] };
    installDbMock(state);

    const result = await getDO('history-no-tokens').dispatchPush(
      historyPush('history-no-tokens-key')
    );

    expect(result.kind).toBe('no_tokens');
    expect(state.historyInserts ?? []).toHaveLength(0);
  });

  it('writes no row for a push the rate limit suppresses', async () => {
    const state: DbState = { tokens: [{ user_id: 'user-1', token: 'tok1' }] };
    installDbMock(state);
    const stub = getDO('history-rate-limit');
    const rateLimit = { key: 'history-rate-limit', limit: 1, windowSeconds: 60 };

    expect((await stub.dispatchPush({ ...historyPush('history-rl-1'), rateLimit })).kind).toBe(
      'delivered'
    );
    expect((await stub.dispatchPush({ ...historyPush('history-rl-2'), rateLimit })).kind).toBe(
      'suppressed_rate_limit'
    );

    expect(state.historyInserts).toHaveLength(1);
  });

  it('writes no row for a kind that has no message list', async () => {
    const state: DbState = { tokens: [{ user_id: 'user-1', token: 'tok1' }] };
    installDbMock(state);

    const result = await getDO('history-os-only').dispatchPush(
      baseInput({
        presenceContext: null,
        badge: null,
        idempotencyKey: 'history-os-only-key',
        push: {
          title: 'T',
          body: 'B',
          data: {
            type: 'session_live_update',
            schemaVersion: 1,
            event: 'end',
            content: {},
          } as unknown as PushData,
        },
      })
    );

    expect(result.kind).toBe('delivered');
    expect(state.historyInserts ?? []).toHaveLength(0);
  });

  it('keeps the delivery outcome and writes no row when the history write fails', async () => {
    const state: DbState = {
      tokens: [{ user_id: 'user-1', token: 'tok1' }],
      historyInsertError: new Error('insert failed for user-1 secret body'),
    };
    installDbMock(state);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await getDO('history-write-fails').dispatchPush(
      historyPush('history-write-fails-key')
    );

    expect(result.kind).toBe('delivered');
    expect(state.historyInserts ?? []).toHaveLength(0);
    // The failure is logged content-free: never the row, the user, or the
    // provider error text.
    expect(warn).toHaveBeenCalledWith('notification_history_write_failed', {
      pushType: 'cloud_agent_session',
      errorName: 'Error',
    });
    warn.mockRestore();
  });

  it('records the row through the local push sink as well', async () => {
    setPushSinkModeForTesting('log');
    const state: DbState = { tokens: [{ user_id: 'user-1', token: 'tok1' }] };
    installDbMock(state);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await getDO('history-sink').dispatchPush(historyPush('history-sink-key'));

    expect(result.kind).toBe('delivered');
    expect(state.historyInserts).toHaveLength(1);
    log.mockRestore();
  });
});

describe('NotificationChannelDO.dispatchPush — secrets source', () => {
  // Synthetic values; each source holds a different one, so a read of the
  // wrong source, or a fallback to it, cannot pass.
  const STORE_TOKEN = 'store-expo-fixture';
  const BUNDLE_TOKEN = 'bundle-expo-fixture';

  function stsBinding(secrets: Record<string, string>, missing: string[] = []) {
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'notifications',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-26T00:00:00.000Z',
      secrets: Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
      ),
      missing,
    }));
    return { getBundle };
  }

  /** Runs a fresh object on the real storage with the given environment and STS binding. */
  function dispatchWith(
    workerEnv: string,
    sts: { getBundle(): Promise<unknown> },
    userId: string
  ): Promise<DispatchPushOutcome> {
    const objectEnv = {
      HYPERDRIVE: env.HYPERDRIVE,
      EVENT_SERVICE: env.EVENT_SERVICE,
      RECEIPTS_QUEUE: env.RECEIPTS_QUEUE,
      PUSH_SINK_MODE: '',
      EXPO_ACCESS_TOKEN: env.EXPO_ACCESS_TOKEN,
      WORKER_ENV: workerEnv,
      STS: sts,
    };
    return runInDurableObject(getDO(userId), (_instance, state) =>
      new NotificationChannelDO(state, objectEnv as never).dispatchPush(
        baseInput({ userId, idempotencyKey: `k-${userId}`, presenceContext: null })
      )
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['development', STORE_TOKEN],
    ['production', BUNDLE_TOKEN],
  ])('sends in %s with the Expo token of its source', async (workerEnv, expected) => {
    const userId = `user-source-${workerEnv}`;
    installDbMock({ tokens: [{ user_id: userId, token: 'tok1' }] });
    const storeRead = vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue(STORE_TOKEN);
    const sts = stsBinding({ NOTIFICATIONS_EXPO_ACCESS_TOKEN: BUNDLE_TOKEN });

    const result = await dispatchWith(workerEnv, sts, userId);

    expect(result.kind).toBe('delivered');
    expect(vi.mocked(sendPushNotifications).mock.calls[0]?.[1]).toBe(expected);
    expect(storeRead).toHaveBeenCalledTimes(workerEnv === 'production' ? 0 : 1);
    expect(sts.getBundle).toHaveBeenCalledTimes(workerEnv === 'production' ? 1 : 0);
  });

  it('fails in production when the bundle lacks the token, without reading the store', async () => {
    const userId = 'user-source-missing';
    installDbMock({ tokens: [{ user_id: userId, token: 'tok1' }] });
    const storeRead = vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue(STORE_TOKEN);
    const sts = stsBinding({}, ['NOTIFICATIONS_EXPO_ACCESS_TOKEN']);

    await expect(dispatchWith('production', sts, userId)).rejects.toThrow(
      /NOTIFICATIONS_EXPO_ACCESS_TOKEN/
    );
    expect(sendPushNotifications).not.toHaveBeenCalled();
    expect(storeRead).not.toHaveBeenCalled();
  });
});

const OPEN_GATES: [string, { WORKER_ENV: string; NOTIFICATIONS_PUSH_ENABLED: string }][] = [
  ['staging, switch true', { WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' }],
  ['development, switch false', { WORKER_ENV: 'development', NOTIFICATIONS_PUSH_ENABLED: 'false' }],
];

describe('NotificationChannelDO — staging push gate', () => {
  type ChannelStub = DurableObjectStub<NotificationChannelDO>;
  const restores: (() => void)[] = [];

  // The DO and the test can share one env object, so every value set on the
  // instance env, bindings included, is put back after each test. `env` is
  // protected on the DO class; the test reaches it as a plain record.
  async function setPushGate(stub: ChannelStub, vars: Record<string, unknown>) {
    await runInDurableObject(stub, instance => {
      const instanceEnv = (instance as unknown as { env: Record<string, unknown> }).env;
      const previous = Object.fromEntries(Object.keys(vars).map(key => [key, instanceEnv[key]]));
      restores.push(() => Object.assign(instanceEnv, previous));
      Object.assign(instanceEnv, vars);
    });
  }

  async function closeStagingGate(stub: ChannelStub, vars = {}) {
    await setPushGate(stub, { WORKER_ENV: 'staging', ...vars });
  }

  // An acceptance an earlier deployment recorded: Expo took the push and
  // reported one stale token, and the receipt bookkeeping is still owed.
  async function seedAcceptedRecord(stub: ChannelStub, idempotencyKey: string) {
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put(`idem:${idempotencyKey}`, {
        stage: 'accepted',
        ts: Date.now(),
        ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'tok1' }],
        staleTokens: ['tok-stale'],
        finalStage: 'delivered',
      });
      await state.storage.setAlarm(Date.now() + 30_000);
    });
  }

  async function readIdem(stub: ChannelStub, idempotencyKey: string) {
    return runInDurableObject(stub, async (_inst, state) => ({
      idem: await state.storage.get<{ stage: string; ts: number }>(`idem:${idempotencyKey}`),
      alarm: await state.storage.getAlarm(),
    }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
  });

  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
    setPushSinkModeForTesting(undefined);
  });

  it.each([
    ['absent', {}],
    ['empty', { NOTIFICATIONS_PUSH_ENABLED: '' }],
    ['false', { NOTIFICATIONS_PUSH_ENABLED: 'false' }],
    ['TRUE', { NOTIFICATIONS_PUSH_ENABLED: 'TRUE' }],
    ['a JSON boolean', { NOTIFICATIONS_PUSH_ENABLED: true }],
  ])('stops a staging dispatch before Expo when the switch is %s', async (label, vars) => {
    const userId = `staging-off-${label}`;
    const state: DbState = { tokens: [{ user_id: userId, token: 'tok1' }] };
    installDbMock(state);
    const receiptSpy = vi.spyOn(env.RECEIPTS_QUEUE, 'send');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO(userId);
    await closeStagingGate(stub, vars);
    const input = baseInput({ userId, idempotencyKey: `k-${userId}` });

    const first = await stub.dispatchPush(input);
    const replay = await stub.dispatchPush(input);

    expect(first).toEqual({ kind: 'no_tokens' });
    expect(replay).toEqual({ kind: 'duplicate' });
    expect(env.EXPO_ACCESS_TOKEN.get).not.toHaveBeenCalled();
    expect(sendPushNotifications).not.toHaveBeenCalled();
    expect(receiptSpy).not.toHaveBeenCalled();
    expect(state.historyInserts).toBeUndefined();
    expect(log).toHaveBeenCalledWith('notifications_push_disabled', { surface: 'expo_push' });
    // The badge is in-app state, not a provider send, so it still counts.
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
    const stored = await readIdem(stub, `k-${userId}`);
    expect(stored.idem).toMatchObject({ stage: 'push_disabled' });
    expect(stored.alarm).not.toBeNull();
  });

  it('stops the retry of a dispatch left pending before the gate closed', async () => {
    installDbMock({ tokens: [{ user_id: 'staging-pending', token: 'tok1' }] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(new Error('expo unavailable'));
    const stub = getDO('staging-pending');
    const input = baseInput({ userId: 'staging-pending', idempotencyKey: 'k-staging-pending' });

    const beforeGate = await stub.dispatchPush(input);
    await closeStagingGate(stub);
    const retry = await stub.dispatchPush(input);

    expect(beforeGate).toEqual({ kind: 'failed', error: 'notifications_expo_send_failed (Error)' });
    expect(retry).toEqual({ kind: 'no_tokens' });
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(env.EXPO_ACCESS_TOKEN.get).toHaveBeenCalledOnce();
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
    expect((await readIdem(stub, 'k-staging-pending')).idem).toMatchObject({
      stage: 'push_disabled',
    });
  });

  it('settles an earlier accepted push on replay without a receipt check', async () => {
    installDbMock({ tokens: [{ user_id: 'staging-accepted-replay', token: 'tok1' }] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const receiptSpy = vi
      .spyOn(env.RECEIPTS_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('receipt queue unavailable'));
    const stub = getDO('staging-accepted-replay');
    const input = baseInput({
      userId: 'staging-accepted-replay',
      badge: null,
      idempotencyKey: 'k-staging-accepted-replay',
    });

    const beforeGate = await stub.dispatchPush(input);
    await closeStagingGate(stub);
    const replay = await stub.dispatchPush(input);

    expect(beforeGate.kind).toBe('failed');
    expect(replay).toEqual({ kind: 'duplicate' });
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(receiptSpy).toHaveBeenCalledOnce();
    expect((await readIdem(stub, 'k-staging-accepted-replay')).idem).toMatchObject({
      stage: 'delivered',
    });
  });

  it('settles an earlier accepted push from the alarm without a receipt check', async () => {
    installDbMock({ tokens: [{ user_id: 'staging-accepted-alarm', token: 'tok1' }] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const receiptSpy = vi
      .spyOn(env.RECEIPTS_QUEUE, 'send')
      .mockRejectedValueOnce(new Error('receipt queue unavailable'));
    const stub = getDO('staging-accepted-alarm');

    const beforeGate = await stub.dispatchPush(
      baseInput({
        userId: 'staging-accepted-alarm',
        badge: null,
        idempotencyKey: 'k-staging-accepted-alarm',
      })
    );
    await closeStagingGate(stub);
    await runInDurableObject(stub, async instance => {
      await (instance as unknown as { alarm: () => Promise<void> }).alarm();
    });

    expect(beforeGate.kind).toBe('failed');
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(receiptSpy).toHaveBeenCalledOnce();
    const stored = await readIdem(stub, 'k-staging-accepted-alarm');
    expect(stored.idem).toMatchObject({ stage: 'delivered' });
    // Settled, so the alarm does not come back for a bookkeeping repair.
    expect(stored.alarm ?? Infinity).toBeGreaterThan(Date.now() + 60_000);
  });

  it.each(OPEN_GATES)('sends and publishes the receipt check in %s', async (label, vars) => {
    const userId = `push-open-${label}`;
    installDbMock({ tokens: [{ user_id: userId, token: 'tok1' }] });
    const receiptSpy = vi.spyOn(env.RECEIPTS_QUEUE, 'send');
    const stub = getDO(userId);
    await setPushGate(stub, vars);

    const result = await stub.dispatchPush(baseInput({ userId, idempotencyKey: `k-${userId}` }));

    expect(result).toEqual({ kind: 'delivered', tokenCount: 1 });
    expect(env.EXPO_ACCESS_TOKEN.get).toHaveBeenCalledOnce();
    expect(sendPushNotifications).toHaveBeenCalledOnce();
    expect(receiptSpy).toHaveBeenCalledOnce();
    expect((await readIdem(stub, `k-${userId}`)).idem).toMatchObject({ stage: 'delivered' });
  });

  it.each([
    ['absent', {}],
    ['false', { NOTIFICATIONS_PUSH_ENABLED: 'false' }],
  ])('keeps the sink off a gated dispatch when the switch is %s', async (label, vars) => {
    setPushSinkModeForTesting('log');
    const userId = `staging-sink-${label}`;
    const state: DbState = { tokens: [{ user_id: userId, token: 'tok1' }] };
    installDbMock(state);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO(userId);
    await closeStagingGate(stub, vars);
    const input = baseInput({ userId, idempotencyKey: `k-${userId}` });

    const first = await stub.dispatchPush(input);
    const replay = await stub.dispatchPush(input);

    expect(first).toEqual({ kind: 'no_tokens' });
    expect(replay).toEqual({ kind: 'duplicate' });
    expect(log).toHaveBeenCalledWith('notifications_push_disabled', { surface: 'expo_push' });
    expect(log.mock.calls.some(([event]) => event === 'agent_push_sink_payload')).toBe(false);
    expect(state.historyInserts).toBeUndefined();
    expect(sendPushNotifications).not.toHaveBeenCalled();
    expect((await readIdem(stub, `k-${userId}`)).idem).toMatchObject({ stage: 'push_disabled' });
  });

  it('lets the local sink record a staging dispatch when the switch is exactly true', async () => {
    setPushSinkModeForTesting('log');
    const state: DbState = { tokens: [{ user_id: 'staging-sink-open', token: 'tok1' }] };
    installDbMock(state);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO('staging-sink-open');
    await closeStagingGate(stub, { NOTIFICATIONS_PUSH_ENABLED: 'true' });

    const result = await stub.dispatchPush(
      baseInput({ userId: 'staging-sink-open', idempotencyKey: 'k-staging-sink-open' })
    );

    expect(result).toEqual({ kind: 'delivered', tokenCount: 1 });
    expect(log.mock.calls.some(([event]) => event === 'agent_push_sink_payload')).toBe(true);
    expect(sendPushNotifications).not.toHaveBeenCalled();
    expect(state.historyInserts).toHaveLength(1);
  });

  it.each(['replay', 'alarm'])('settles unbound stale-token bookkeeping on %s', async path => {
    const userId = `staging-accepted-unbound-${path}`;
    const key = `k-${userId}`;
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockImplementation(() => {
      throw new Error('the gated bookkeeping must not create a database client');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO(userId);
    await seedAcceptedRecord(stub, key);
    // A staging deployment without the database or receipt queue bindings:
    // any read of either throws, and the bookkeeping would report it.
    await closeStagingGate(stub, { HYPERDRIVE: undefined, RECEIPTS_QUEUE: undefined });

    if (path === 'replay') {
      const replay = await stub.dispatchPush(baseInput({ userId, idempotencyKey: key }));
      expect(replay).toEqual({ kind: 'duplicate' });
    } else {
      await runInDurableObject(stub, async instance => {
        await (instance as unknown as { alarm: () => Promise<void> }).alarm();
      });
    }

    expect(dbSpy).not.toHaveBeenCalled();
    expect(sendPushNotifications).not.toHaveBeenCalled();
    expect(env.EXPO_ACCESS_TOKEN.get).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('notifications_push_disabled', {
      surface: 'accepted_bookkeeping',
    });
    const stored = await readIdem(stub, key);
    expect(stored.idem).toMatchObject({ stage: 'delivered' });
    if (path === 'alarm') {
      // Settled, so no bookkeeping repair alarm comes back.
      expect(stored.alarm ?? Infinity).toBeGreaterThan(Date.now() + 60_000);
    }
  });

  it('refuses a staging dispatch before presence, rate limit and any database client', async () => {
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockImplementation(() => {
      throw new Error('the gated dispatch must not create a database client');
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO('staging-unbound-dispatch');
    await closeStagingGate(stub, { HYPERDRIVE: undefined, RECEIPTS_QUEUE: undefined });
    const input = baseInput({
      userId: 'staging-unbound-dispatch',
      idempotencyKey: 'k-staging-unbound-dispatch',
      rateLimit: { key: 'agent:staging-unbound', limit: 5, windowSeconds: 600 },
    });

    const first = await stub.dispatchPush(input);
    const replay = await stub.dispatchPush(input);

    expect(first).toEqual({ kind: 'no_tokens' });
    expect(replay).toEqual({ kind: 'duplicate' });
    expect(dbSpy).not.toHaveBeenCalled();
    expect(env.EVENT_SERVICE.isUserInContext).not.toHaveBeenCalled();
    expect(env.EXPO_ACCESS_TOKEN.get).not.toHaveBeenCalled();
    expect(sendPushNotifications).not.toHaveBeenCalled();
    // The optional badge applies exactly once; the replay does not repeat it.
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
    const stored = await runInDurableObject(stub, async (_inst, state) => ({
      idem: await state.storage.get<{ stage: string }>('idem:k-staging-unbound-dispatch'),
      rateLimits: [...(await state.storage.list({ prefix: 'rl:' })).keys()],
    }));
    expect(stored).toMatchObject({ idem: { stage: 'push_disabled' }, rateLimits: [] });
  });

  it('refuses a staging glanceable refresh before any state, snapshot or database read', async () => {
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockImplementation(() => {
      throw new Error('the gated refresh must not create a database client');
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('the gated refresh must not fetch'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO('staging-refresh');
    await closeStagingGate(stub, { HYPERDRIVE: undefined });

    await stub.refreshGlanceableSnapshot({ userId: 'staging-refresh', organizationId: null });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dbSpy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('notifications_push_disabled', {
      surface: 'glanceable_refresh',
    });
    const events = log.mock.calls.map(([entry]) => (entry as { event?: unknown }).event);
    expect(events).not.toContain('glanceable_delivery');
    expect(events).not.toContain('glanceable_snapshot_build');
    const written = await runInDurableObject(stub, async (_inst, state) => [
      ...(await state.storage.list({ prefix: 'glanceable' })).keys(),
    ]);
    expect(written).toEqual([]);
  });

  it('keeps or reclaims refused pending refreshes from the alarm and still runs idem GC', async () => {
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockImplementation(() => {
      throw new Error('the gated alarm must not create a database client');
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('the gated alarm must not fetch'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO('staging-alarm');
    const now = Date.now();
    const liveKey = `glanceable-pending:${JSON.stringify(['staging-alarm', null])}`;
    const live = {
      userId: 'staging-alarm',
      organizationId: null,
      dueAt: now - 1_000,
      deferredAt: now - 60_000,
    };
    const expiredKey = `glanceable-pending:${JSON.stringify(['staging-alarm', 'org_old'])}`;
    await runInDurableObject(stub, async (_inst, state) => {
      await state.storage.put(liveKey, live);
      await state.storage.put(expiredKey, {
        userId: 'staging-alarm',
        organizationId: 'org_old',
        dueAt: now - GLANCEABLE_SNAPSHOT_EXPIRY_MS,
        deferredAt: now - GLANCEABLE_SNAPSHOT_EXPIRY_MS - 10_000,
      });
      await state.storage.put('idem:k-staging-alarm-old', {
        stage: 'delivered',
        ts: now - 2 * 60 * 60 * 1000,
      });
      await state.storage.put('rl:agent:staging-alarm-old', {
        expiresAt: now - 1_000,
        timestamps: [now - 700_000],
      });
    });
    await closeStagingGate(stub, { HYPERDRIVE: undefined });

    await runInDurableObject(stub, async instance => {
      await (instance as unknown as { alarm: () => Promise<void> }).alarm();
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dbSpy).not.toHaveBeenCalled();
    const events = log.mock.calls.map(([entry]) => (entry as { event?: unknown }).event);
    expect(events).not.toContain('glanceable_delivery');
    const stored = await runInDurableObject(stub, async (_inst, state) => ({
      pending: Object.fromEntries(await state.storage.list({ prefix: 'glanceable-pending:' })),
      idem: await state.storage.get('idem:k-staging-alarm-old'),
      rateLimit: await state.storage.get('rl:agent:staging-alarm-old'),
      alarm: await state.storage.getAlarm(),
    }));
    // The due record is neither delivered nor rescheduled for its due time:
    // it stays, and the alarm returns once, at its expiry, to reclaim it.
    expect(stored.pending).toEqual({ [liveKey]: live });
    expect(stored.idem).toBeUndefined();
    expect(stored.rateLimit).toBeUndefined();
    expect(stored.alarm).toBe(live.deferredAt + GLANCEABLE_SNAPSHOT_EXPIRY_MS);
  });

  it('opens no STS bundle on any gated path, even with the binding present', async () => {
    const getBundle = vi.fn(async () => {
      throw new Error('a gated path must not open the STS bundle');
    });
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockImplementation(() => {
      throw new Error('a gated path must not create a database client');
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('a gated path must not fetch'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stub = getDO('staging-sts');
    await seedAcceptedRecord(stub, 'k-staging-sts-accepted');
    await closeStagingGate(stub, {
      STS: { getBundle },
      HYPERDRIVE: undefined,
      RECEIPTS_QUEUE: undefined,
    });

    const dispatch = await stub.dispatchPush(
      baseInput({ userId: 'staging-sts', idempotencyKey: 'k-staging-sts' })
    );
    const replay = await stub.dispatchPush(
      baseInput({ userId: 'staging-sts', idempotencyKey: 'k-staging-sts-accepted' })
    );
    await stub.refreshGlanceableSnapshot({ userId: 'staging-sts', organizationId: null });
    await runInDurableObject(stub, async instance => {
      await (instance as unknown as { alarm: () => Promise<void> }).alarm();
    });

    expect(dispatch).toEqual({ kind: 'no_tokens' });
    expect(replay).toEqual({ kind: 'duplicate' });
    expect(getBundle).not.toHaveBeenCalled();
    expect(dbSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(env.EXPO_ACCESS_TOKEN.get).not.toHaveBeenCalled();
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });
});

describe('NotificationChannelDO.dispatchPush with UTS delivery grants', () => {
  const LIVE_SID = '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11';
  const DEAD_SID = '6a8f8e43-1d2f-4c84-9f62-0d6c4c1b2e33';
  const asked: unknown[] = [];

  function grantsAnswer(status: number) {
    vi.spyOn(env.STS, 'mintTokens').mockImplementation(async request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'minted.uts.token',
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    const utsFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = (await new Request(input, init).json()) as {
        pairs: { user_id: string; sid: string }[];
      };
      asked.push(body.pairs);
      return status === 200
        ? Response.json({
            live: body.pairs.filter(pair => pair.sid === LIVE_SID),
            held: [],
          })
        : new Response(null, { status });
    });
    restoreFetch = () => utsFetch.mockRestore();
    return utsFetch;
  }

  let restoreFetch = () => {};
  /** The tokens Expo received: what the send's own admission let through before submitting. */
  const submitted: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    asked.length = 0;
    submitted.length = 0;
    vi.spyOn(env.EXPO_ACCESS_TOKEN, 'get').mockResolvedValue('test-token');
    vi.spyOn(env.EVENT_SERVICE, 'isUserInContext').mockResolvedValue(false);
    vi.mocked(sendPushNotifications).mockImplementation(
      async (messages, _accessToken, _isCurrent, admit) => {
        const sent = admit === undefined ? messages : await admit(messages);
        submitted.push(...sent.map(message => String(message.to)));
        return {
          ticketTokenPairs: sent.map((message, index) => ({
            ticketId: `t${index}`,
            token: String(message.to),
          })),
          staleTokens: [],
          ticketErrors: [],
        };
      }
    );
    installDbMock({
      tokens: [
        { user_id: 'user-1', token: 'legacy-token' },
        { user_id: 'user-1', token: 'live-token', uts_sid: LIVE_SID },
        { user_id: 'user-1', token: 'revoked-token', uts_sid: DEAD_SID },
      ],
    });
  });

  afterEach(() => {
    restoreFetch();
    restoreFetch = () => {};
    // Later suites get the module mock's fixed answer back.
    vi.mocked(sendPushNotifications).mockImplementation(async () => ({
      ticketTokenPairs: [{ ticketId: 't1', token: 'tok1' }],
      staleTokens: [],
      ticketErrors: [],
    }));
  });

  it('sends to a legacy token and a live grant, never to a revoked grant', async () => {
    grantsAnswer(200);

    const result = await getDO('grants-live').dispatchPush(baseInput({ idempotencyKey: 'g1' }));

    expect(result.kind).toBe('delivered');
    expect(submitted.sort()).toEqual(['legacy-token', 'live-token']);
    // Once at the token read and again right before the Expo submission.
    expect(asked).toEqual([
      [
        { user_id: 'user-1', sid: LIVE_SID },
        { user_id: 'user-1', sid: DEAD_SID },
      ],
      [{ user_id: 'user-1', sid: LIVE_SID }],
    ]);
  });

  it('skips every stamped token while UTS cannot answer, and still sends the legacy one', async () => {
    grantsAnswer(503);

    const result = await getDO('grants-outage').dispatchPush(baseInput({ idempotencyKey: 'g2' }));

    expect(result.kind).toBe('delivered');
    expect(submitted).toEqual(['legacy-token']);
  });

  it('skips a grant revoked between the token read and the Expo batch', async () => {
    const utsFetch = grantsAnswer(200);
    utsFetch.mockImplementationOnce(async (input, init) => {
      const body = (await new Request(input, init).json()) as {
        pairs: { user_id: string; sid: string }[];
      };
      asked.push(body.pairs);
      return Response.json({
        live: body.pairs.filter(pair => pair.sid === LIVE_SID),
        held: [],
      });
    });
    utsFetch.mockImplementationOnce(async () => Response.json({ live: [], held: [] }));

    const result = await getDO('grants-revoked-late').dispatchPush(
      baseInput({ idempotencyKey: 'g4' })
    );

    expect(result.kind).toBe('delivered');
    expect(submitted).toEqual(['legacy-token']);
  });

  it('answers no_tokens when every token belongs to a grant that is not live, for good', async () => {
    grantsAnswer(200);
    installDbMock({
      tokens: [{ user_id: 'user-1', token: 'revoked-token', uts_sid: DEAD_SID }],
    });
    const stub = getDO('grants-dead');

    const result = await stub.dispatchPush(baseInput({ idempotencyKey: 'g3' }));

    expect(result).toEqual({ kind: 'no_tokens' });
    expect(sendPushNotifications).not.toHaveBeenCalled();
    // A complete answer that names nothing live is terminal: a replay sends nothing.
    expect(await stub.dispatchPush(baseInput({ idempotencyKey: 'g3' }))).toEqual({
      kind: 'duplicate',
    });
    expect(sendPushNotifications).not.toHaveBeenCalled();
  });

  it('stays retryable when UTS cannot answer at the token read, and a replay after recovery sends', async () => {
    const utsFetch = grantsAnswer(200);
    installDbMock({
      tokens: [{ user_id: 'user-1', token: 'live-token', uts_sid: LIVE_SID }],
    });
    utsFetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    const stub = getDO('grants-outage-read');

    const first = await stub.dispatchPush(baseInput({ idempotencyKey: 'g6' }));

    expect(first.kind).toBe('failed');
    expect(sendPushNotifications).not.toHaveBeenCalled();

    const replay = await stub.dispatchPush(baseInput({ idempotencyKey: 'g6' }));

    expect(replay.kind).toBe('delivered');
    expect(submitted).toEqual(['live-token']);
    // The replay reused the first attempt's badge increment.
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
  });

  it('stays retryable when UTS cannot answer right before the send, and a replay after recovery sends', async () => {
    const utsFetch = grantsAnswer(200);
    installDbMock({
      tokens: [{ user_id: 'user-1', token: 'live-token', uts_sid: LIVE_SID }],
    });
    utsFetch.mockImplementationOnce(async () =>
      Response.json({ live: [{ user_id: 'user-1', sid: LIVE_SID }] })
    );
    utsFetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    const stub = getDO('grants-outage-send');

    const first = await stub.dispatchPush(baseInput({ idempotencyKey: 'g7' }));

    expect(first.kind).toBe('failed');
    expect(submitted).toEqual([]);

    const replay = await stub.dispatchPush(baseInput({ idempotencyKey: 'g7' }));

    expect(replay.kind).toBe('delivered');
    expect(submitted).toEqual(['live-token']);
    await expect(stub.listNonZeroBuckets()).resolves.toEqual([
      { badgeBucket: 'conv1', badgeCount: 1 },
    ]);
  });

  it('never replays a legacy push it already sent while a stamped token waited on UTS', async () => {
    grantsAnswer(503);
    const stub = getDO('grants-outage-mixed');

    const first = await stub.dispatchPush(baseInput({ idempotencyKey: 'g8' }));

    expect(first.kind).toBe('delivered');
    expect(submitted).toEqual(['legacy-token']);
    expect(await stub.dispatchPush(baseInput({ idempotencyKey: 'g8' }))).toEqual({
      kind: 'duplicate',
    });
    expect(submitted).toEqual(['legacy-token']);
  });

  it('suppresses a grant a prepared hold masks, stays retryable, and sends after the abort', async () => {
    const utsFetch = grantsAnswer(200);
    installDbMock({
      tokens: [{ user_id: 'user-1', token: 'held-token', uts_sid: DEAD_SID }],
    });
    // The hold masks the account: the grant is held, not ended, and nothing is retired.
    utsFetch.mockImplementationOnce(async (input, init) => {
      const body = (await new Request(input, init).json()) as {
        pairs: { user_id: string; sid: string }[];
      };
      asked.push(body.pairs);
      return Response.json({ live: [], held: body.pairs });
    });
    // After the abort every pair is live again, at both the token read and the admission.
    utsFetch.mockImplementation(async (input, init) => {
      const body = (await new Request(input, init).json()) as {
        pairs: { user_id: string; sid: string }[];
      };
      asked.push(body.pairs);
      return Response.json({ live: body.pairs, held: [] });
    });
    const stub = getDO('grants-held');

    const first = await stub.dispatchPush(baseInput({ idempotencyKey: 'g9' }));

    // A retryable failure with no terminal marker, so the replay after the abort sends.
    expect(first.kind).toBe('failed');
    expect(sendPushNotifications).not.toHaveBeenCalled();
    const replay = await stub.dispatchPush(baseInput({ idempotencyKey: 'g9' }));
    expect(replay.kind).toBe('delivered');
    expect(submitted).toEqual(['held-token']);
  });

  it('answers no_tokens when the only grant ends between the token read and the send', async () => {
    const utsFetch = grantsAnswer(200);
    installDbMock({
      tokens: [{ user_id: 'user-1', token: 'live-token', uts_sid: LIVE_SID }],
    });
    utsFetch.mockImplementationOnce(async () =>
      Response.json({ live: [{ user_id: 'user-1', sid: LIVE_SID }], held: [] })
    );
    utsFetch.mockImplementationOnce(async () => Response.json({ live: [], held: [] }));

    const result = await getDO('grants-ended-late').dispatchPush(
      baseInput({ idempotencyKey: 'g5' })
    );

    expect(result).toEqual({ kind: 'no_tokens' });
    expect(submitted).toEqual([]);
  });
});
