import {
  type SessionLiveActivityContentState,
  sessionLiveActivityRelevance,
} from '@kilocode/notifications';
import { describe, expect, it, vi } from 'vitest';

import {
  androidSessionMemoryKey,
  deliverSessionCards,
  planSessionCardSend,
  SESSION_CARD_FINISHED_DISMISS_MS,
  sessionLiveUpdateExpoMessage,
  type AndroidSessionSend,
  type SessionCardDeliveryDeps,
  type SessionCardSend,
  type SessionCardSource,
} from './session-card-delivery';

const updatedAt = '2026-10-12T10:00:00.000Z';
const nowSeconds = Date.parse(updatedAt) / 1000;

function source(row: Partial<NonNullable<SessionCardSource['row']>>): SessionCardSource {
  return {
    sessionId: 'ses_1',
    row: {
      title: 'Fix login',
      status: 'busy',
      statusUpdatedAt: '2026-10-12T09:00:00.000Z',
      scheduledAt: null,
      approvalKey: null,
      ...row,
    },
  };
}

function plan(
  next: SessionCardSource,
  previous?: SessionLiveActivityContentState
): ReturnType<typeof planSessionCardSend> {
  return planSessionCardSend({
    token: 'card',
    sessionId: 'ses_1',
    source: next,
    previous,
    updatedAt,
    nowSeconds,
  });
}

function shown(next: SessionCardSource): SessionLiveActivityContentState {
  const planned = plan(next);
  if (planned === null) throw new Error('expected a send');
  return planned.content;
}

describe('planSessionCardSend', () => {
  it('uses priority 10 only when the card enters needs input', () => {
    expect(plan(source({ status: 'question' }))?.send).toMatchObject({
      event: 'update',
      priority: 10,
      relevanceScore: sessionLiveActivityRelevance('needsInput', '2026-10-12T09:00:00.000Z'),
    });
    expect(
      plan(source({ status: 'question' }), shown(source({ status: 'busy' })))?.send.priority
    ).toBe(10);
    // A permission request that replaces a question keeps the needs-input kind.
    const permission = plan(
      source({ status: 'permission', approvalKey: 'b'.repeat(64) }),
      shown(source({ status: 'question' }))
    );
    expect(permission?.send).toMatchObject({ event: 'update', priority: 5 });
    expect(permission?.content).toMatchObject({ awaitingPermission: true });
  });

  it('uses priority 5 for running and scheduled updates', () => {
    expect(plan(source({ status: 'busy' }))?.send).toMatchObject({
      priority: 5,
      relevanceScore: sessionLiveActivityRelevance('running', '2026-10-12T09:00:00.000Z'),
    });
    const scheduled = plan(
      source({ status: 'scheduled', scheduledAt: '2026-10-12T12:00:00.000Z' }),
      shown(source({ status: 'busy' }))
    );
    expect(scheduled?.send.priority).toBe(5);
    expect(scheduled?.content).toMatchObject({
      statusKind: 'scheduled',
      scheduledAt: '2026-10-12T12:00:00.000Z',
    });
  });

  it('skips a push that does not change what the card shows', () => {
    const previous = {
      ...shown(source({ status: 'busy' })),
      updatedAt: '2026-10-12T09:59:00.000Z',
    };
    expect(plan(source({ status: 'busy' }), previous)).toBeNull();
  });

  it('keeps the shown timer when the row has no status time and the kind holds', () => {
    const previous = shown(source({ status: 'busy' }));
    expect(plan(source({ status: 'busy', statusUpdatedAt: null }), previous)).toBeNull();
    expect(
      plan(source({ status: 'question', statusUpdatedAt: null }), previous)?.content
    ).toMatchObject({ statusSince: updatedAt });
  });

  it('ends a finished session with the Finished content and a 15 minute dismissal', () => {
    const finished = plan(
      source({ status: 'idle', statusUpdatedAt: '2026-10-12T09:58:00.000Z' }),
      shown(source({ status: 'busy' }))
    );
    expect(finished?.send).toMatchObject({
      event: 'end',
      priority: 10,
      relevanceScore: sessionLiveActivityRelevance('idle', '2026-10-12T09:58:00.000Z'),
      dismissalDateSeconds: nowSeconds + 15 * 60,
    });
    expect(JSON.parse(finished?.send.content.props ?? '{}')).toMatchObject({
      statusKind: 'idle',
      statusSince: '2026-10-12T09:58:00.000Z',
    });
    expect(finished?.send.content.name).toBe('SessionLiveActivity');
  });

  it('sends a step-only change at priority 5 with the new step and the same timer', () => {
    const previous = shown(source({ status: 'busy' }));
    const step = { verb: 'editing' as const, target: 'auth.ts' };
    const planned = plan(
      source({
        status: 'busy',
        summary: {
          step,
          plan: { done: 3, total: 7, current: 'Write tests' },
          changes: null,
          failure: null,
        },
        lastActivityAt: '2026-10-12T09:59:30.000Z',
      }),
      previous
    );
    expect(planned?.send).toMatchObject({ event: 'update', priority: 5 });
    expect(planned?.content).toMatchObject({
      currentStep: step,
      plan: { done: 3, total: 7, current: 'Write tests' },
      statusSince: previous.statusSince,
    });
    // The quiet window closes five minutes after the last activity.
    expect(planned?.send.staleAtSeconds).toBe(
      Math.floor(Date.parse('2026-10-12T09:59:30.000Z') / 1000) + 300
    );
  });

  it('keeps the aggregate stale window for a card that is not working', () => {
    const planned = plan(
      source({ status: 'question', lastActivityAt: '2026-10-12T09:59:30.000Z' })
    );
    expect(planned?.send.staleAtSeconds).toBe(nowSeconds + 30 * 60);
  });

  it('ends a failed session with the stopped content at priority 10', () => {
    const failed = plan(
      source({
        status: 'idle',
        statusUpdatedAt: '2026-10-12T09:58:00.000Z',
        summary: {
          step: null,
          plan: { done: 2, total: 5, current: null },
          changes: { files: 3, added: 12, removed: 4 },
          failure: { kind: 'provider' },
        },
      }),
      shown(source({ status: 'busy' }))
    );
    expect(failed?.send).toMatchObject({
      event: 'end',
      priority: 10,
      dismissalDateSeconds: nowSeconds + 900,
    });
    expect(JSON.parse(failed?.send.content.props ?? '{}')).toMatchObject({
      statusKind: 'failed',
      failure: { kind: 'provider' },
      outcome: { kind: 'changes' },
      changes: { files: 3, added: 12, removed: 4 },
    });
  });

  it('reads an opened pull request as the outcome of a finished session', () => {
    const finished = plan(source({ status: 'idle', prOpened: true }));
    expect(finished?.content).toMatchObject({ statusKind: 'idle', outcome: { kind: 'pr_opened' } });
  });

  it('drops the command when the permission is answered', () => {
    const waiting = plan(
      source({
        status: 'permission',
        approvalKey: 'a'.repeat(64),
        permissionCommand: 'pnpm drizzle migrate',
      })
    );
    expect(waiting?.content.permissionCommand).toBe('pnpm drizzle migrate');
    const answered = plan(source({ status: 'busy' }), waiting?.content);
    expect(answered?.content.permissionCommand).toBeNull();
  });

  it('ends a deleted or out-of-scope session at once', () => {
    const previous = shown(source({ status: 'busy' }));
    const gone = plan({ sessionId: 'ses_1', row: null }, previous);
    expect(gone?.send).toMatchObject({
      event: 'end',
      priority: 10,
      dismissalDateSeconds: nowSeconds,
    });
    // Neutral content: never the title the card showed before.
    expect(gone?.content).toEqual({
      sessionId: 'ses_1',
      title: null,
      statusKind: 'idle',
      statusSince: updatedAt,
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt,
    });
    expect(JSON.stringify(gone?.send.content)).not.toContain('Fix login');
    expect(previous.title).toBe('Fix login');
  });
});

describe('deliverSessionCards', () => {
  function harness(tokens: { token: string; sessionId: string }[]) {
    const memory = new Map<string, SessionLiveActivityContentState>();
    const sends: SessionCardSend[] = [];
    const deps: SessionCardDeliveryDeps = {
      listIosSessionActivityTokens: vi.fn(async () => tokens),
      sendIosSessionLiveActivity: vi.fn(async (send: SessionCardSend) => {
        sends.push(send);
        return send.token !== 'rejected';
      }),
      sessionCardMemory: {
        list: async () => new Map(memory),
        put: async (token, content) => {
          memory.set(token, content);
        },
        delete: async keys => {
          for (const key of keys) memory.delete(key);
        },
      },
    };
    return { deps, memory, sends };
  }

  const deliver = (
    deps: SessionCardDeliveryDeps,
    sources: readonly SessionCardSource[] | 'end_all'
  ) =>
    deliverSessionCards(
      { userId: 'u1', organizationId: null, sources, updatedAt, timestampSeconds: 7, nowSeconds },
      deps
    );

  it('remembers only accepted updates and forgets tokens that left the scope', async () => {
    const { deps, memory, sends } = harness([
      { token: 'card', sessionId: 'ses_1' },
      { token: 'rejected', sessionId: 'ses_1' },
      { token: 'unread', sessionId: 'ses_other' },
    ]);
    memory.set('gone', shown(source({})));

    await deliver(deps, [source({ status: 'busy' })]);

    // A token whose session the build did not read waits for its own refresh.
    expect(sends.map(send => send.token)).toEqual(['card', 'rejected']);
    expect([...memory.keys()]).toEqual(['card']);
    expect(deps.sendIosSessionLiveActivity).toHaveBeenCalledWith(expect.anything(), 7, undefined);

    await deliver(deps, [source({ status: 'busy' })]);
    expect(sends.map(send => send.token)).toEqual(['card', 'rejected', 'rejected']);
  });

  it('forgets a card after its end is accepted', async () => {
    const { deps, memory } = harness([{ token: 'card', sessionId: 'ses_1' }]);
    await deliver(deps, [source({ status: 'busy' })]);
    expect(memory.has('card')).toBe(true);
    await deliver(deps, [source({ status: 'idle' })]);
    expect(memory.has('card')).toBe(false);
  });

  it('logs bounded rejection attribution without leaking raw failure details', async () => {
    const tokens = Array.from({ length: 7 }, (_, index) => ({
      token: `ExponentPushToken[secret-token-${index}]`,
      sessionId: `ses_secret_${index}`,
    }));
    const rejection = (index: number, error: unknown) => {
      if (index === 0) return Promise.resolve(false);
      return Promise.reject(error);
    };
    const reasons: Record<number, unknown> = {
      1: Object.assign(new Error('raw failure secret-token-1 ses_secret_1'), { statusCode: 502 }),
      2: Object.assign(new Error('another raw failure secret-token-2'), { statusCode: 502 }),
      3: Object.assign(new TypeError('type failure secret-token-3'), { status: 503 }),
      4: Object.assign(new Error('out of range secret-token-4'), { statusCode: 700 }),
      5: new Error(
        'NotificationDiagnosticError: notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)'
      ),
      6: new Error('unrecognized secret-token-6 ses_secret_6'),
    };
    const memory = new Map<string, SessionLiveActivityContentState>();
    const deps: SessionCardDeliveryDeps = {
      listIosSessionActivityTokens: async () => tokens,
      sendIosSessionLiveActivity: async send => {
        const index = tokens.findIndex(target => target.token === send.token);
        return rejection(index, reasons[index]);
      },
      sessionCardMemory: {
        list: async () => new Map(memory),
        put: async (key, content) => {
          memory.set(key, content);
        },
        delete: async keys => {
          for (const key of keys) memory.delete(key);
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await deliver(
        deps,
        tokens.map(({ sessionId }) => ({ ...source({ status: 'busy' }), sessionId }))
      );

      expect(warn).toHaveBeenCalledTimes(1);
      const call = warn.mock.calls[0]!;
      expect(call[0]).toBe('Some session card sends failed');
      const payload = call[1] as {
        attempted: number;
        failed: number;
        failures: Record<string, number>;
      };
      expect(payload).toEqual({
        attempted: 7,
        failed: 6,
        failures: {
          'notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)': 1,
          'notifications_session_card_delivery_failed (Error)': 2,
          'notifications_session_card_delivery_failed (Error); status=502': 2,
          'notifications_session_card_delivery_failed (TypeError); status=503': 1,
        },
      });
      expect(Object.keys(payload.failures)).toEqual([
        'notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)',
        'notifications_session_card_delivery_failed (Error)',
        'notifications_session_card_delivery_failed (Error); status=502',
        'notifications_session_card_delivery_failed (TypeError); status=503',
      ]);
      // No card was accepted, so no rejected token is remembered.
      expect([...memory.keys()]).toEqual([]);
      const serialized = JSON.stringify(payload);
      for (const secret of [
        'secret-token',
        'ses_secret_',
        'raw failure',
        'another raw failure',
        'type failure',
        'out of range',
        'unrecognized',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('ends every card when the user lost the scope', async () => {
    const { deps, sends } = harness([
      { token: 'a', sessionId: 'ses_1' },
      { token: 'b', sessionId: 'ses_2' },
    ]);
    await deliver(deps, 'end_all');
    expect(
      sends.map(({ token, event, dismissalDateSeconds }) => [token, event, dismissalDateSeconds])
    ).toEqual([
      ['a', 'end', nowSeconds],
      ['b', 'end', nowSeconds],
    ]);
  });

  it('sends nothing once a newer revision owns the scope', async () => {
    const { deps, sends } = harness([{ token: 'card', sessionId: 'ses_1' }]);
    await deliver({ ...deps, isCurrent: async () => false }, [source({ status: 'busy' })]);
    expect(sends).toHaveLength(0);
  });

  it('sends one batch per platform and applies each card outcome to memory', async () => {
    const memory = new Map<string, SessionLiveActivityContentState>();
    const iosBatch = vi.fn(
      async (
        _sends: readonly SessionCardSend[],
        _timestampSeconds: number,
        _isCurrent?: () => Promise<boolean>
      ) => [
        { status: 'accepted' as const },
        { status: 'skipped' as const },
        {
          status: 'failed' as const,
          error: Object.assign(new Error('ios reject'), { statusCode: 502 }),
        },
      ]
    );
    const androidBatch = vi.fn(
      async (_sends: readonly AndroidSessionSend[], _isCurrent?: () => Promise<boolean>) => [
        { status: 'accepted' as const },
      ]
    );
    const deps: SessionCardDeliveryDeps = {
      listIosSessionActivityTokens: vi.fn(async () => [
        { token: 'ios-a', sessionId: 'ses_1' },
        { token: 'ios-b', sessionId: 'ses_1' },
        { token: 'ios-c', sessionId: 'ses_1' },
      ]),
      sendIosSessionLiveActivities: iosBatch,
      listAndroidSessionTokens: vi.fn(async () => [
        { token: 'ExponentPushToken[android]', sessionId: 'ses_1' },
      ]),
      sendAndroidSessionLiveUpdates: androidBatch,
      sessionCardMemory: {
        list: async () => new Map(memory),
        put: async (key, content) => {
          memory.set(key, content);
        },
        delete: async keys => {
          for (const key of keys) memory.delete(key);
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await deliver(deps, [source({ status: 'busy' })]);

      expect(iosBatch).toHaveBeenCalledTimes(1);
      expect(iosBatch.mock.calls[0]?.[0].map(send => send.token)).toEqual([
        'ios-a',
        'ios-b',
        'ios-c',
      ]);
      expect(iosBatch.mock.calls[0]?.[1]).toBe(7);
      expect(androidBatch).toHaveBeenCalledTimes(1);
      expect(androidBatch.mock.calls[0]?.[0].map(send => [send.token, send.sessionId])).toEqual([
        ['ExponentPushToken[android]', 'ses_1'],
      ]);
      expect([...memory.keys()].sort()).toEqual(
        ['ios-a', androidSessionMemoryKey('ExponentPushToken[android]', 'ses_1')].sort()
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toMatchObject({
        attempted: 4,
        failed: 1,
        failures: { 'notifications_session_card_delivery_failed (Error); status=502': 1 },
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('passes end-all sends to both batch adapters and forgets only accepted ends', async () => {
    const memory = new Map<string, SessionLiveActivityContentState>([
      ['ios-a', shown(source({}))],
      ['ios-b', shown(source({}))],
      [androidSessionMemoryKey('ExponentPushToken[android]', 'ses_1'), shown(source({}))],
    ]);
    const iosBatch = vi.fn(async (sends: readonly SessionCardSend[]) =>
      sends.map((_, index) =>
        index === 0 ? { status: 'accepted' as const } : { status: 'skipped' as const }
      )
    );
    const androidBatch = vi.fn(
      async (_sends: readonly AndroidSessionSend[], _isCurrent?: () => Promise<boolean>) => [
        { status: 'accepted' as const },
      ]
    );
    const deps: SessionCardDeliveryDeps = {
      listIosSessionActivityTokens: async () => [
        { token: 'ios-a', sessionId: 'ses_1' },
        { token: 'ios-b', sessionId: 'ses_1' },
      ],
      sendIosSessionLiveActivities: iosBatch,
      listAndroidSessionTokens: async () => [
        { token: 'ExponentPushToken[android]', sessionId: 'ses_1' },
      ],
      sendAndroidSessionLiveUpdates: androidBatch,
      sessionCardMemory: {
        list: async () => new Map(memory),
        put: async (key, content) => {
          memory.set(key, content);
        },
        delete: async keys => {
          for (const key of keys) memory.delete(key);
        },
      },
    };

    await deliver(deps, 'end_all');

    expect(iosBatch.mock.calls[0]?.[0].map(send => send.event)).toEqual(['end', 'end']);
    expect(androidBatch.mock.calls[0]?.[0].map(send => [send.event, send.dismissAfterMs])).toEqual([
      ['end', 0],
    ]);
    expect([...memory.keys()]).toEqual(['ios-b']);
  });

  it('keeps the other platform progressing when one batch adapter rejects', async () => {
    const memory = new Map<string, SessionLiveActivityContentState>();
    const iosBatch = vi.fn(
      async (
        _sends: readonly SessionCardSend[],
        _timestampSeconds: number,
        _isCurrent?: () => Promise<boolean>
      ) => {
        throw new Error('apns batch down');
      }
    );
    const androidBatch = vi.fn(
      async (_sends: readonly AndroidSessionSend[], _isCurrent?: () => Promise<boolean>) => [
        { status: 'accepted' as const },
      ]
    );
    const deps: SessionCardDeliveryDeps = {
      listIosSessionActivityTokens: async () => [
        { token: 'ios-a', sessionId: 'ses_1' },
        { token: 'ios-b', sessionId: 'ses_1' },
      ],
      sendIosSessionLiveActivities: iosBatch,
      listAndroidSessionTokens: async () => [
        { token: 'ExponentPushToken[android]', sessionId: 'ses_1' },
      ],
      sendAndroidSessionLiveUpdates: androidBatch,
      sessionCardMemory: {
        list: async () => new Map(memory),
        put: async (key, content) => {
          memory.set(key, content);
        },
        delete: async keys => {
          for (const key of keys) memory.delete(key);
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await deliver(deps, [source({ status: 'busy' })]);

      expect([...memory.keys()]).toEqual([
        androidSessionMemoryKey('ExponentPushToken[android]', 'ses_1'),
      ]);
      expect(warn.mock.calls[0]?.[1]).toMatchObject({
        attempted: 3,
        failed: 2,
        failures: { 'notifications_session_card_delivery_failed (Error)': 2 },
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('does not call batch adapters when no card changed or any input was empty', async () => {
    const iosBatch = vi.fn(
      async (
        _sends: readonly SessionCardSend[],
        _timestampSeconds: number,
        _isCurrent?: () => Promise<boolean>
      ) => []
    );
    const androidBatch = vi.fn(
      async (_sends: readonly AndroidSessionSend[], _isCurrent?: () => Promise<boolean>) => []
    );
    const deps: SessionCardDeliveryDeps = {
      listIosSessionActivityTokens: async () => [],
      sendIosSessionLiveActivities: iosBatch,
      listAndroidSessionTokens: async () => [],
      sendAndroidSessionLiveUpdates: androidBatch,
    };

    await deliver(deps, []);
    await deliver(deps, 'end_all');

    expect(iosBatch).not.toHaveBeenCalled();
    expect(androidBatch).not.toHaveBeenCalled();
  });

  function androidHarness(tokens: { token: string; sessionId: string }[]) {
    const memory = new Map<string, SessionLiveActivityContentState>();
    const sends: AndroidSessionSend[] = [];
    const deps: SessionCardDeliveryDeps = {
      listAndroidSessionTokens: vi.fn(async () => tokens),
      sendAndroidSessionLiveUpdate: vi.fn(async (send: AndroidSessionSend) => {
        sends.push(send);
        return send.token !== 'rejected';
      }),
      sessionCardMemory: {
        list: async () => new Map(memory),
        put: async (key, content) => {
          memory.set(key, content);
        },
        delete: async keys => {
          for (const key of keys) memory.delete(key);
        },
      },
    };
    return { deps, memory, sends };
  }

  it('sends one Expo data message per followed session on Android', async () => {
    const { deps, memory, sends } = androidHarness([
      { token: 'ExponentPushToken[aaa]', sessionId: 'ses_1' },
    ]);

    await deliver(deps, [source({ status: 'busy' })]);

    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      token: 'ExponentPushToken[aaa]',
      sessionId: 'ses_1',
      event: 'update',
    });
    expect(sends[0]?.dismissAfterMs).toBeUndefined();
    expect(memory.has(androidSessionMemoryKey('ExponentPushToken[aaa]', 'ses_1'))).toBe(true);

    // The same content again is not pushed (spec "Updates" rule 2).
    await deliver(deps, [source({ status: 'busy' })]);
    expect(sends).toHaveLength(1);
  });

  it('keeps one device token per session on Android', async () => {
    const { deps, sends } = androidHarness([
      { token: 'ExponentPushToken[aaa]', sessionId: 'ses_1' },
      { token: 'ExponentPushToken[aaa]', sessionId: 'ses_2' },
    ]);

    await deliver(deps, [
      source({ status: 'busy' }),
      { ...source({ status: 'busy' }), sessionId: 'ses_2' },
    ]);

    expect(sends.map(send => send.sessionId).sort()).toEqual(['ses_1', 'ses_2']);
  });

  it('ends an Android session after the finished window, and at once with no content', async () => {
    const { deps, sends } = androidHarness([
      { token: 'ExponentPushToken[aaa]', sessionId: 'ses_1' },
    ]);

    await deliver(deps, [source({ status: 'idle' })]);
    expect(sends[0]?.event).toBe('end');
    expect(sends[0]?.dismissAfterMs).toBe(SESSION_CARD_FINISHED_DISMISS_MS);

    await deliver(deps, 'end_all');
    expect(sends[1]).toMatchObject({ event: 'end', dismissAfterMs: 0 });
    expect(sends[1]?.content.title).toBeNull();
  });

  it('builds one high-priority data-only Expo message per Android session', () => {
    const message = sessionLiveUpdateExpoMessage({
      token: 'ExponentPushToken[aaa]',
      sessionId: 'ses_1',
      event: 'update',
      content: shown(source({})),
    });
    expect(message).toMatchObject({
      to: 'ExponentPushToken[aaa]',
      priority: 'high',
      sound: null,
      _contentAvailable: true,
      data: { type: 'session_live_update', schemaVersion: 1, event: 'update' },
    });
  });
});
