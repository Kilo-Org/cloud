/* eslint-disable require-await, @typescript-eslint/require-await -- fakes settle without await */
/* eslint-disable max-lines -- one cohesive suite for the shared answer path and its republish poll */
import { type CloudAgentEvent, type ConnectionConfig } from '@kilocode/cloud-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Keep this suite on the pure vitest project: mock every RN / Expo / SDK
// side-effect import that `approve-ask.ts` pulls transitively before loading the
// module under test. The record store and the publisher factory are sibling
// modules (`waiting-ask`, `create-publisher`); their own suites cover them.
const answerPermissionMutate = vi.fn();
const orgAnswerPermissionMutate = vi.fn();
const getSessionQuery = vi.fn();
const getPreviewStatusQuery = vi.fn();
const listActiveSessionsQuery = vi.fn();
const readAppUnlockPreference = vi.fn();
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    activeSessions: { list: { query: listActiveSessionsQuery } },
    cliSessionsV2: {
      get: { query: getSessionQuery },
      getPreviewStatus: { query: getPreviewStatusQuery },
    },
    cloudAgentNext: { answerPermission: { mutate: answerPermissionMutate } },
    organizations: {
      cloudAgentNext: { answerPermission: { mutate: orgAnswerPermissionMutate } },
    },
  },
}));
const fetchCloudAgentStreamTicket = vi.fn();
/** Mirrors the real class: the suite replaces the module, so `instanceof` here is the SUT's. */
class StreamTicketHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StreamTicketHttpError';
    this.status = status;
  }
}
vi.mock('@/lib/cloud-agent-stream-ticket', () => ({
  fetchCloudAgentStreamTicket,
  StreamTicketHttpError,
}));
const createConnection = vi.fn();
vi.mock('@kilocode/cloud-agent-sdk', () => ({ createConnection }));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.test',
  CLOUD_AGENT_WS_URL: 'wss://ws.test',
  WEB_BASE_URL: 'https://web.test',
}));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: vi.fn(() => ({})),
}));
const buildActiveSessionsTrayInput = vi.fn((organizationId: string | null) => ({
  includeCloudAgentSessions: true,
  organizationId,
}));
vi.mock('@/lib/active-sessions-live', () => ({ buildActiveSessionsTrayInput }));
vi.mock('@/lib/auth/app-unlock-preference', () => ({ readAppUnlockPreference }));
const readWaitingAsk = vi.fn();
const recordWaitingAsk = vi.fn();
const getWaitingAsk = vi.fn<() => object | null>(() => null);
vi.mock('./waiting-ask', () => ({ readWaitingAsk, recordWaitingAsk, getWaitingAsk }));
const createGlanceablePublisher = vi.fn();
vi.mock('./create-publisher', () => ({ createGlanceablePublisher }));
// The suite exercises the answer and republish paths with injected deps; the
// bounded ack-hydration wait has its own coverage in session-attention.test.ts
// and would otherwise spend the 2 s settle budget in every refresh case.
vi.mock('./ack-hydration', () => ({
  whenGlanceableAckHydrationSettled: () => Promise.resolve(),
}));

const { answerSessionPermission, refreshGlanceableSnapshot, runGlanceableApprove } =
  await import('@/lib/glanceable/approve-ask');
const { NotApprovableError } = await import('@/lib/glanceable/cloud-agent-session');
// The pending-permission read is its own module; this suite owns its cases too.
const {
  PendingPermissionTimeoutError,
  resolveLeadingPendingPermissionId,
  resolvePendingPermissionId,
} = await import('@/lib/glanceable/pending-permission');
// The unreadable-projection error has its own module; one class per file.
const { PendingPermissionUnreadableError } =
  await import('@/lib/glanceable/pending-permission-unreadable-error');
// The real ack store: the republish's counts must read it, so the suite drives
// it rather than replacing it.
const { ackSessionAttention, isAttentionAcked, __resetSessionAttentionForTests } =
  await import('@/lib/session-attention');
const { _resetGlanceablePersistForTests, adoptGlanceableScopeKey } =
  await import('@/lib/glanceable/persist');
const {
  _askBoundListenerCountForTests,
  _resetAskBindingForTests,
  _setAskBindingForTests,
  recordSelectedAsk,
} = await import('@/lib/glanceable/ask-binding');

function connectedFrame(permissionIds: readonly string[]): CloudAgentEvent {
  return {
    eventId: 1,
    sessionId: 'agent_1',
    streamEventType: 'connected',
    timestamp: '2026-01-01T00:00:00.000Z',
    data: {
      pendingInteractions: {
        revision: 1,
        questions: [],
        permissions: permissionIds.map(id => ({ id })),
      },
    },
  };
}

/** A `connected` frame carrying a raw `data` payload, decoded or not. */
function connectedFrameWithData(data: unknown): CloudAgentEvent {
  return {
    eventId: 1,
    sessionId: 'agent_1',
    streamEventType: 'connected',
    timestamp: '2026-01-01T00:00:00.000Z',
    data,
  };
}

/** A fake stream: every frame fires on the next microtask once connect runs. */
function fakeStream(frames: readonly CloudAgentEvent[]) {
  const connect = vi.fn();
  const destroy = vi.fn();
  const open = (config: ConnectionConfig): { connect: () => void; destroy: () => void } => ({
    connect: () => {
      connect();
      for (const frame of frames) {
        queueMicrotask(() => {
          config.onEvent(frame);
        });
      }
    },
    destroy: () => {
      destroy();
    },
  });
  return { connect, destroy, open };
}

const resolveTicket = async () => ({ ticket: 'ticket', expiresAt: Date.now() + 60_000 });

const PERMISSION_ASK = {
  kiloSessionId: 'ses_1',
  status: 'permission',
  isCloudAgent: true,
  scopeKey: 'scope',
  organizationId: null,
  userId: 'user_1',
  recordedAt: 1,
  statusUpdatedAt: '2026-01-01T00:00:00.000Z',
  boundPermissionId: 'perm_1',
};

function withCode(code: string): Error {
  return Object.assign(new Error(code), { data: { code } });
}

describe('answerSessionPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('answers through the organization client when an organization is set', async () => {
    orgAnswerPermissionMutate.mockResolvedValue({ success: true });
    await answerSessionPermission({
      kiloSessionId: 'ses_1',
      cloudAgentSessionId: 'agent_1',
      organizationId: 'org_1',
      requestId: 'perm_1',
      response: 'once',
    });
    expect(orgAnswerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_1', permissionId: 'perm_1', response: 'once', organizationId: 'org_1' },
      { context: { skipBatch: true } }
    );
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(getSessionQuery).not.toHaveBeenCalled();
  });

  it('answers through the personal client when no organization is set', async () => {
    answerPermissionMutate.mockResolvedValue({ success: true });
    await answerSessionPermission({
      kiloSessionId: 'ses_1',
      cloudAgentSessionId: 'agent_1',
      organizationId: null,
      requestId: 'perm_1',
      response: 'always',
    });
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_1', permissionId: 'perm_1', response: 'always' },
      { context: { skipBatch: true } }
    );
    expect(orgAnswerPermissionMutate).not.toHaveBeenCalled();
  });

  it('resolves the cloud-agent id from the row when the caller does not know it', async () => {
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: 'agent_2' });
    answerPermissionMutate.mockResolvedValue({ success: true });
    await answerSessionPermission({
      kiloSessionId: 'ses_2',
      requestId: 'perm_2',
      response: 'reject',
    });
    expect(getSessionQuery).toHaveBeenCalledWith({ session_id: 'ses_2' });
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_2', permissionId: 'perm_2', response: 'reject' },
      { context: { skipBatch: true } }
    );
  });

  it('throws NOT_APPROVABLE when the row has no cloud-agent session id', async () => {
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: null });
    await expect(
      answerSessionPermission({ kiloSessionId: 'ses_3', requestId: 'perm_3', response: 'once' })
    ).rejects.toBeInstanceOf(NotApprovableError);
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(orgAnswerPermissionMutate).not.toHaveBeenCalled();
  });

  it('throws NOT_APPROVABLE when the row has a whitespace-only cloud-agent session id', async () => {
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: '   ' });
    await expect(
      answerSessionPermission({ kiloSessionId: 'ses_4', requestId: 'perm_4', response: 'once' })
    ).rejects.toBeInstanceOf(NotApprovableError);
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(orgAnswerPermissionMutate).not.toHaveBeenCalled();
  });
});

describe('resolvePendingPermissionId', () => {
  /** A target that names a request id, so the read has something to match. */
  const byId = (permissionId: string) => ({ kind: 'permissionId' as const, permissionId });

  it('returns the matching id and closes the stream', async () => {
    const stream = fakeStream([connectedFrame(['perm_first']), connectedFrame(['perm_second'])]);
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    expect(match).toEqual({ kind: 'matched', permissionId: 'perm_first' });
    expect(stream.connect).toHaveBeenCalledTimes(1);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('opens the session stream with the shared URL, Origin header, and lifecycle hooks', async () => {
    const opened: ConnectionConfig[] = [];
    const stream = fakeStream([connectedFrame(['perm_first'])]);
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      {
        getTicket: resolveTicket,
        createConnection: config => {
          opened.push(config);
          return stream.open(config);
        },
      }
    );
    expect(match).toEqual({ kind: 'matched', permissionId: 'perm_first' });
    const config = opened[0];
    expect(config).toBeDefined();
    if (!config) {
      throw new Error('expected a connection config');
    }
    const wsUrl = new URL(
      typeof config.websocketUrl === 'string' ? config.websocketUrl : config.websocketUrl()
    );
    expect(wsUrl.pathname).toBe('/stream');
    expect(wsUrl.searchParams.get('cloudAgentSessionId')).toBe('agent_1');
    expect(wsUrl.searchParams.get('ticket')).toBeNull();
    expect(config.websocketHeaders).toEqual({ Origin: 'https://web.test' });
    expect(config.lifecycleHooks).toBeDefined();
  });

  it('matches a request that is not the first pending one', async () => {
    // The projection keeps requests in arrival order, so the drawn request can
    // sit behind another one that is still pending.
    const stream = fakeStream([connectedFrame(['perm_first', 'perm_second'])]);
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_second') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    expect(match).toEqual({ kind: 'matched', permissionId: 'perm_second' });
  });

  it('matches a drawn approval key to the request it was minted for', async () => {
    const keyOf = vi.fn(async (kiloSessionId: string, permissionId: string) =>
      JSON.stringify([kiloSessionId, permissionId])
    );
    const stream = fakeStream([connectedFrame(['perm_first', 'perm_second'])]);
    const match = await resolvePendingPermissionId(
      {
        cloudAgentSessionId: 'agent_1',
        target: {
          kind: 'approvalKey',
          kiloSessionId: 'ses_1',
          approvalKey: JSON.stringify(['ses_1', 'perm_second']),
        },
      },
      { getTicket: resolveTicket, createConnection: stream.open, approvalKey: keyOf }
    );
    expect(match).toEqual({ kind: 'matched', permissionId: 'perm_second' });
    // One key per candidate, and the key names the session the target carries.
    expect(keyOf).toHaveBeenNthCalledWith(1, 'ses_1', 'perm_first');
    expect(keyOf).toHaveBeenNthCalledWith(2, 'ses_1', 'perm_second');
  });

  it('is none when the connect carries no pending permission', async () => {
    const stream = fakeStream([connectedFrame([])]);
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    expect(match).toEqual({ kind: 'none' });
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects as unreadable for a decodable frame with no projection', async () => {
    // The control plane omits the projection when it holds no snapshot: absence is unknown, not empty.
    const stream = fakeStream([connectedFrameWithData({})]);
    const pending = resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    await expect(pending).rejects.toBeInstanceOf(PendingPermissionUnreadableError);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'an identity this module cannot reduce to an id',
      {
        pendingInteractions: {
          revision: 1,
          questions: [],
          permissions: [{ requestID: 'perm_x' }],
        },
      },
    ],
    ['an empty id', { pendingInteractions: { permissions: [{ id: '' }] } }],
    ['a projection that is not an object', { pendingInteractions: 'nope' }],
  ])('rejects as unreadable for %s and closes the stream', async (_label, data) => {
    // A frame this module cannot decode is no proof that nothing is pending.
    const stream = fakeStream([connectedFrameWithData(data)]);
    const pending = resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    await expect(pending).rejects.toBeInstanceOf(PendingPermissionUnreadableError);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('is stale when other requests are pending and the drawn one is not', async () => {
    const stream = fakeStream([connectedFrame(['perm_other'])]);
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_drawn') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    expect(match).toEqual({ kind: 'stale' });
  });

  it('is stale, never the first entry, when the drawn approval key matches nothing', async () => {
    const stream = fakeStream([connectedFrame(['perm_first', 'perm_second'])]);
    const match = await resolvePendingPermissionId(
      {
        cloudAgentSessionId: 'agent_1',
        target: { kind: 'approvalKey', kiloSessionId: 'ses_1', approvalKey: 'a'.repeat(64) },
      },
      {
        getTicket: resolveTicket,
        createConnection: stream.open,
        approvalKey: async () => 'b'.repeat(64),
      }
    );
    expect(match).toEqual({ kind: 'stale' });
  });

  it('is ambiguous when two pending requests answer the drawn identity', async () => {
    const stream = fakeStream([connectedFrame(['perm_first', 'perm_second'])]);
    const match = await resolvePendingPermissionId(
      {
        cloudAgentSessionId: 'agent_1',
        target: { kind: 'approvalKey', kiloSessionId: 'ses_1', approvalKey: 'k'.repeat(64) },
      },
      {
        getTicket: resolveTicket,
        createConnection: stream.open,
        approvalKey: async () => 'k'.repeat(64),
      }
    );
    expect(match).toEqual({ kind: 'ambiguous' });
  });

  it('counts one request carried twice as one match', async () => {
    const stream = fakeStream([connectedFrame(['perm_first', 'perm_first'])]);
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    expect(match).toEqual({ kind: 'matched', permissionId: 'perm_first' });
  });

  it('rejects with a retryable timeout and closes the stream when the deadline fires', async () => {
    const stream = fakeStream([]);
    const deadlines: (() => void)[] = [];
    const cancelled = vi.fn();
    const pending = resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first'), timeoutMs: 50 },
      {
        getTicket: resolveTicket,
        createConnection: stream.open,
        setTimeout: handler => {
          deadlines.push(handler);
          return () => {
            cancelled();
          };
        },
      }
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(PendingPermissionTimeoutError);
    await vi.waitFor(() => {
      expect(stream.connect).toHaveBeenCalledTimes(1);
    });
    deadlines[0]?.();
    await assertion;
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects when the ticket fetch outlives the deadline', async () => {
    const deadlines: (() => void)[] = [];
    const openConnection = vi.fn();
    const pending = resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first'), timeoutMs: 50 },
      {
        // A route that never answers must not hold the headless approve: the
        // deadline covers the ticket fetch, not only the stream.
        getTicket: async () => new Promise<{ ticket: string; expiresAt: number }>(() => undefined),
        createConnection: openConnection,
        setTimeout: handler => {
          deadlines.push(handler);
          return () => undefined;
        },
      }
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(PendingPermissionTimeoutError);
    expect(deadlines).toHaveLength(1);
    deadlines[0]?.();
    await assertion;
    expect(openConnection).not.toHaveBeenCalled();
  });

  it('aborts the in-flight ticket request when the deadline settles the read', async () => {
    const deadlines: (() => void)[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const pending = resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first'), timeoutMs: 50 },
      {
        getTicket: async (_sessionId, _organizationId, options) => {
          signals.push(options?.signal);
          return new Promise<{ ticket: string; expiresAt: number }>(() => undefined);
        },
        createConnection: vi.fn(),
        setTimeout: handler => {
          deadlines.push(handler);
          return () => undefined;
        },
      }
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(PendingPermissionTimeoutError);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    deadlines[0]?.();
    await assertion;
    // The POST is cancelled, not abandoned: nothing stays in flight past the
    // promise the deadline settled.
    expect(signals[0]?.aborted).toBe(true);
  });

  it('aborts the ticket request once the read settles with an answer', async () => {
    const stream = fakeStream([connectedFrame(['perm_first'])]);
    const signals: (AbortSignal | undefined)[] = [];
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_first') },
      {
        getTicket: async (_sessionId, _organizationId, options) => {
          signals.push(options?.signal);
          return { ticket: 'ticket', expiresAt: Date.now() + 60_000 };
        },
        createConnection: stream.open,
      }
    );
    expect(match).toEqual({ kind: 'matched', permissionId: 'perm_first' });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('rejects when the connected frame lands after the deadline', async () => {
    const stream = fakeStream([connectedFrame(['perm_late'])]);
    const clock = { now: 1000 };
    const cancelled = vi.fn();
    const pending = resolvePendingPermissionId(
      { cloudAgentSessionId: 'agent_1', target: byId('perm_late'), timeoutMs: 50 },
      {
        getTicket: resolveTicket,
        createConnection: stream.open,
        // The second read (the frame check) is past startedAt + timeoutMs.
        now: () => {
          const read = clock.now;
          clock.now += 1000;
          return read;
        },
        setTimeout: () => () => {
          cancelled();
        },
      }
    );
    await expect(pending).rejects.toBeInstanceOf(PendingPermissionTimeoutError);
  });
});

describe('resolveLeadingPendingPermissionId', () => {
  it("returns the projection's oldest request and closes the stream", async () => {
    const stream = fakeStream([connectedFrame(['perm_first', 'perm_second'])]);
    const permissionId = await resolveLeadingPendingPermissionId(
      { cloudAgentSessionId: 'agent_1' },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    expect(permissionId).toBe('perm_first');
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('returns null when the connect carries no pending permission', async () => {
    const stream = fakeStream([connectedFrame([])]);
    await expect(
      resolveLeadingPendingPermissionId(
        { cloudAgentSessionId: 'agent_1' },
        { getTicket: resolveTicket, createConnection: stream.open }
      )
    ).resolves.toBeNull();
  });

  it('rejects as unreadable for a decodable frame with no projection', async () => {
    const stream = fakeStream([connectedFrameWithData({})]);
    const pending = resolveLeadingPendingPermissionId(
      { cloudAgentSessionId: 'agent_1' },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    await expect(pending).rejects.toBeInstanceOf(PendingPermissionUnreadableError);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects as unreadable when the projection carries no id this module can read', async () => {
    // The leading read names no request it did not observe, so it fails instead.
    const stream = fakeStream([
      connectedFrameWithData({
        pendingInteractions: {
          revision: 1,
          questions: [],
          permissions: [{ requestID: 'perm_x' }],
        },
      }),
    ]);
    const pending = resolveLeadingPendingPermissionId(
      { cloudAgentSessionId: 'agent_1' },
      { getTicket: resolveTicket, createConnection: stream.open }
    );
    await expect(pending).rejects.toBeInstanceOf(PendingPermissionUnreadableError);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects with the retryable timeout, like the matching read', async () => {
    const stream = fakeStream([]);
    const deadlines: (() => void)[] = [];
    const pending = resolveLeadingPendingPermissionId(
      { cloudAgentSessionId: 'agent_1', timeoutMs: 50 },
      {
        getTicket: resolveTicket,
        createConnection: stream.open,
        setTimeout: handler => {
          deadlines.push(handler);
          return () => undefined;
        },
      }
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(PendingPermissionTimeoutError);
    await vi.waitFor(() => {
      expect(stream.connect).toHaveBeenCalledTimes(1);
    });
    deadlines[0]?.();
    await assertion;
  });
});

describe('runGlanceableApprove', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The ack store is module-level: drop one case's answers before the next.
    __resetSessionAttentionForTests();
    // Biometric App Lock is off unless a case turns it on.
    readAppUnlockPreference.mockResolvedValue('disabled');
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: 'agent_1' });
    fetchCloudAgentStreamTicket.mockImplementation(resolveTicket);
    createConnection.mockImplementation(fakeStream([connectedFrame(['perm_1'])]).open);
  });

  it('is locked without answering when Biometric App Lock is enabled for an aggregate ask', async () => {
    readAppUnlockPreference.mockResolvedValue('enabled');
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockResolvedValue({ success: true });

    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'locked' });

    expect(readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(fetchCloudAgentStreamTicket).not.toHaveBeenCalled();
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('is locked without answering when Biometric App Lock is enabled for a session card', async () => {
    readAppUnlockPreference.mockResolvedValue('enabled');
    orgAnswerPermissionMutate.mockResolvedValue({ success: true });

    await expect(
      runGlanceableApprove({
        target: { kiloSessionId: 'ses_1', organizationId: 'org_1', approvalKey: 'key' },
      })
    ).resolves.toEqual({ kind: 'locked' });

    expect(readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(orgAnswerPermissionMutate).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('stays retryable when the Biometric App Lock preference cannot be confirmed', async () => {
    readAppUnlockPreference.mockResolvedValue('unreadable');
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockResolvedValue({ success: true });

    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });

    expect(readAppUnlockPreference).toHaveBeenCalledTimes(1);
    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('is none when no ask is recorded', async () => {
    readWaitingAsk.mockResolvedValue(null);
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'none' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
  });

  it('is none for a question ask', async () => {
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, status: 'question' });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'none' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
  });

  it('is none for a legacy wrapper session', async () => {
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, isCloudAgent: false });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'none' });
    expect(fetchCloudAgentStreamTicket).not.toHaveBeenCalled();
  });

  it('answers the recorded permission and clears the record', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockResolvedValue({ success: true });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'approved' });
    expect(getSessionQuery).toHaveBeenCalledWith({ session_id: 'ses_1' });
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_1', permissionId: 'perm_1', response: 'once' },
      { context: { skipBatch: true } }
    );
    expect(recordWaitingAsk).toHaveBeenCalledWith(null);
  });

  it('skips the cloud-agent session lookup when the ask carries its bound id', async () => {
    readWaitingAsk.mockResolvedValue({
      ...PERMISSION_ASK,
      boundCloudAgentSessionId: 'agent_bound',
    });
    answerPermissionMutate.mockResolvedValue({ success: true });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'approved' });
    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_bound', permissionId: 'perm_1', response: 'once' },
      { context: { skipBatch: true } }
    );
    expect(recordWaitingAsk).toHaveBeenCalledWith(null);
  });

  it('resolves the cloud-agent session when the mirrored bound id is empty', async () => {
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, boundCloudAgentSessionId: '' });
    answerPermissionMutate.mockResolvedValue({ success: true });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'approved' });
    expect(getSessionQuery).toHaveBeenCalledWith({ session_id: 'ses_1' });
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_1', permissionId: 'perm_1', response: 'once' },
      { context: { skipBatch: true } }
    );
    expect(recordWaitingAsk).toHaveBeenCalledWith(null);
  });

  it('answers the drawn request when another request is pending ahead of it', async () => {
    // The projection keeps requests in arrival order, so the request the ask
    // names can sit behind one that is still pending. The tap answers the drawn
    // one, never the projected first entry.
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, boundPermissionId: 'perm_second' });
    createConnection.mockImplementation(
      fakeStream([connectedFrame(['perm_first', 'perm_second'])]).open
    );
    answerPermissionMutate.mockResolvedValue({ success: true });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'approved' });
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_1', permissionId: 'perm_second', response: 'once' },
      { context: { skipBatch: true } }
    );
    expect(recordWaitingAsk).toHaveBeenCalledWith(null);
  });

  it('is gone, and answers nothing, when the live request is not the bound one', async () => {
    // The ask names `perm_1`; the live projection names `perm_2`. Only the
    // request the ask names is answered, so this tap answers nothing.
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    createConnection.mockImplementation(fakeStream([connectedFrame(['perm_2'])]).open);
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone', replaced: true });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
    // The session still waits on the live request, so its raise is not acked.
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('is retryable, and answers nothing, when the projection cannot be read', async () => {
    // The frame carries no id this module can read, so the ask's bound request
    // is not among the ids the read observed. Nothing is answered, and the ask
    // stays retryable because it may still be pending.
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    createConnection.mockImplementation(
      fakeStream([
        connectedFrameWithData({
          pendingInteractions: { permissions: [{ requestID: 'perm_1' }] },
        }),
      ]).open
    );
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('answers the tapped aggregate request when it still matches the recorded ask', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockResolvedValue({ success: true });
    await expect(
      runGlanceableApprove({
        aggregateTarget: { kiloSessionId: 'ses_1', permissionId: 'perm_1' },
      })
    ).resolves.toEqual({ kind: 'approved' });
    expect(answerPermissionMutate).toHaveBeenCalledWith(
      { sessionId: 'agent_1', permissionId: 'perm_1', response: 'once' },
      { context: { skipBatch: true } }
    );
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(true);
  });

  it('refuses an aggregate target that no longer matches the recorded ask', async () => {
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, boundPermissionId: 'perm_2' });
    await expect(
      runGlanceableApprove({
        aggregateTarget: { kiloSessionId: 'ses_1', permissionId: 'perm_1' },
      })
    ).resolves.toEqual({ kind: 'gone', replaced: true });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('is retryable, with no request read, while the ask names no request', async () => {
    // A record with no binding cannot name a request, so the tap resolves
    // nothing and answers nothing.
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, boundPermissionId: null });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(fetchCloudAgentStreamTicket).not.toHaveBeenCalled();
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('acks the answered raise so the republish counts it as answered', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockResolvedValue({ success: true });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'approved' });
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(true);
  });

  it('acks the raise its ask recorded, not whatever raise is observed next', async () => {
    readWaitingAsk.mockResolvedValue({
      ...PERMISSION_ASK,
      statusUpdatedAt: '2026-09-18T21:00:00.000Z',
    });
    answerPermissionMutate.mockResolvedValue({ success: true });

    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'approved' });

    expect(isAttentionAcked('ses_1', { raiseId: '2026-09-18T21:00:00.000Z' })).toBe(true);
    // A permission raised after the answered one is not suppressed.
    expect(isAttentionAcked('ses_1', { raiseId: '2026-09-18T21:30:00.000Z' })).toBe(false);
  });

  it('acks a raise proven gone, and never acks a retryable failure', async () => {
    // `gone` is terminal (answered elsewhere, or no approvable ask): the raise
    // stops showing as waiting, exactly as the notification action path acks.
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockRejectedValue(withCode('NOT_FOUND'));
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone' });
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(true);

    // Retryable keeps the ask live: the next tap has to answer that same
    // session, so an ack here would hide the raise the user must retry.
    __resetSessionAttentionForTests();
    answerPermissionMutate.mockRejectedValue(new Error('network down'));
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it('does not ack an ask it never answered', async () => {
    readWaitingAsk.mockResolvedValue({ ...PERMISSION_ASK, isCloudAgent: false });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'none' });
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
  });

  it.each([
    ['a transport error', new Error('network down')],
    ['a 5xx server rejection', withCode('INTERNAL_SERVER_ERROR')],
  ])('is retryable for %s and keeps the record', async (_label, error) => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockRejectedValue(error);
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('is gone when the permission is already answered elsewhere', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    answerPermissionMutate.mockRejectedValue(withCode('NOT_FOUND'));
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone' });
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('is gone but replaced, and never acks, when the answer reports not pending', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    createConnection
      .mockImplementationOnce(fakeStream([connectedFrame(['perm_1'])]).open)
      .mockImplementationOnce(fakeStream([connectedFrame(['perm_2'])]).open);
    answerPermissionMutate.mockResolvedValue({ success: false });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone', replaced: true });
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('acks when a not-pending answer left nothing pending', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    createConnection
      .mockImplementationOnce(fakeStream([connectedFrame(['perm_1'])]).open)
      .mockImplementation(fakeStream([connectedFrame([])]).open);
    answerPermissionMutate.mockResolvedValue({ success: false });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone' });
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(true);
  });

  it('is gone when the projection has no pending permission', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    createConnection.mockImplementation(fakeStream([connectedFrame([])]).open);
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
  });

  it('is retryable, not gone, when the pending-permission read times out', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    // A stalled control-plane route is transient: the ask is still pending, so
    // the tap must keep Approve and the failure line, never drop the record.
    fetchCloudAgentStreamTicket.mockImplementation(
      async () => new Promise<{ ticket: string; expiresAt: number }>(() => undefined)
    );
    vi.useFakeTimers();
    try {
      const pending = runGlanceableApprove();
      const assertion = expect(pending).resolves.toEqual({ kind: 'retryable' });
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('is gone when the session has no cloud-agent permission (NOT_APPROVABLE)', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    getSessionQuery.mockResolvedValue({ cloud_agent_session_id: null });
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
  });

  it.each([400, 403, 404, 410])(
    'is gone when the stream ticket is refused with %s: the ask can never be streamed',
    async status => {
      readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
      fetchCloudAgentStreamTicket.mockRejectedValue(
        new StreamTicketHttpError(status, 'Session not found or access denied')
      );
      await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'gone' });
      expect(answerPermissionMutate).not.toHaveBeenCalled();
    }
  );

  it('is retryable, not gone, when the stream ticket refuses with an SSO 403', async () => {
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    fetchCloudAgentStreamTicket.mockRejectedValue(new StreamTicketHttpError(403, 'sso_required'));
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(isAttentionAcked('ses_1', { raiseId: 'permission' })).toBe(false);
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });

  it.each([new Error('network down'), new StreamTicketHttpError(500, 'server exploded')])(
    'is retryable when the stream ticket fails transiently (%s)',
    async rejection => {
      readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
      fetchCloudAgentStreamTicket.mockRejectedValue(rejection);
      await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
      expect(recordWaitingAsk).not.toHaveBeenCalled();
    }
  );

  it('stays retryable when the stream ticket answers 401: the grant renews its own token', async () => {
    // The route answers 401 before it can decide ownership, so this is a stale
    // background credential, not a gone ask. The UTS grant renews its own token
    // on the next request, so the tap stays retryable and never ends the ask.
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    fetchCloudAgentStreamTicket.mockRejectedValue(new StreamTicketHttpError(401, 'Unauthorized'));
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(answerPermissionMutate).not.toHaveBeenCalled();
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('stays retryable when an unauthorized read proves nothing about the ask', async () => {
    // The headless contexts have no app root, so the first tap after a cold
    // start lands here with the ask still waiting. Ending the ask would hide a
    // pending permission from the shade and leave no way to answer it.
    readWaitingAsk.mockResolvedValue(PERMISSION_ASK);
    getSessionQuery.mockRejectedValue(withCode('UNAUTHORIZED'));
    await expect(runGlanceableApprove()).resolves.toEqual({ kind: 'retryable' });
    expect(recordWaitingAsk).not.toHaveBeenCalled();
  });
});

describe('refreshGlanceableSnapshot', () => {
  const ctx = { userId: 'user_1', organizationId: null };

  function makePublisher() {
    return { handleSessions: vi.fn(), redraw: vi.fn() };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // The ack store is module-level: drop one case's answers before the next.
    __resetSessionAttentionForTests();
    _resetGlanceablePersistForTests();
  });

  it('publishes the first response immediately', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'idle' }];
    const fetchRows = vi.fn(async () => rows);
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { fetchRows, createPublisher: () => publisher, sleep: vi.fn() }
    );
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledWith(rows, ctx);
    // No request binding landed during the refresh, so there is nothing to
    // redraw and the frame written by the derive stands.
    expect(publisher.redraw).not.toHaveBeenCalled();
  });

  it('redraws once when the request binding lands during the refresh', async () => {
    const ask = {
      kiloSessionId: 'ses_2',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: 'scope',
      organizationId: null,
      userId: 'user_1',
      recordedAt: 1,
      statusUpdatedAt: '2026-01-01T00:00:00.000Z',
      boundPermissionId: null,
    };
    getWaitingAsk.mockReturnValue(ask);
    _setAskBindingForTests({
      read: async () => ({ permissionId: 'perm_1', cloudAgentSessionId: 'agent_1' }),
    });
    const publisher = makePublisher();
    const rows = [{ id: 'ses_2', status: 'permission' }];
    const fetchRows = vi.fn(async () => {
      recordSelectedAsk(ask);
      return rows;
    });
    try {
      await refreshGlanceableSnapshot(
        { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
        { fetchRows, createPublisher: () => publisher, sleep: vi.fn(), deadlineMs: 0 }
      );
      expect(publisher.redraw).toHaveBeenCalledTimes(1);
      expect(recordWaitingAsk).toHaveBeenCalledWith(
        expect.objectContaining({ boundPermissionId: 'perm_1' })
      );
      expect(_askBoundListenerCountForTests()).toBe(0);
    } finally {
      _resetAskBindingForTests();
      getWaitingAsk.mockReturnValue(null);
    }
  });

  it('does not redraw when no binding landed and unsubscribes when the fetch fails', async () => {
    const publisher = makePublisher();
    const fetchRows = vi.fn(async () => {
      throw new Error('offline');
    });
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { fetchRows, createPublisher: () => publisher, sleep: vi.fn() }
    );
    expect(publisher.redraw).not.toHaveBeenCalled();
    expect(_askBoundListenerCountForTests()).toBe(0);
  });

  it('does not redraw when the binding read fails and unsubscribes afterwards', async () => {
    const ask = {
      kiloSessionId: 'ses_2',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: 'scope',
      organizationId: null,
      userId: 'user_1',
      recordedAt: 1,
      statusUpdatedAt: '2026-01-01T00:00:00.000Z',
      boundPermissionId: null,
    };
    getWaitingAsk.mockReturnValue(ask);
    _setAskBindingForTests({ read: async () => null });
    const publisher = makePublisher();
    const fetchRows = vi.fn(async () => {
      recordSelectedAsk(ask);
      return [{ id: 'ses_2', status: 'permission' }];
    });
    try {
      await refreshGlanceableSnapshot(
        { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
        { fetchRows, createPublisher: () => publisher, sleep: vi.fn(), deadlineMs: 0 }
      );
      expect(publisher.redraw).not.toHaveBeenCalled();
      expect(recordWaitingAsk).not.toHaveBeenCalledWith(
        expect.objectContaining({ boundPermissionId: 'perm_1' })
      );
      expect(_askBoundListenerCountForTests()).toBe(0);
    } finally {
      _resetAskBindingForTests();
      getWaitingAsk.mockReturnValue(null);
    }
  });

  it('counts a raise the answer acked as answered while its tray row still trails', async () => {
    ackSessionAttention('ses_1', 'permission');
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi.fn(async () => rows);
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { fetchRows, createPublisher: () => publisher, sleep: vi.fn(), deadlineMs: 0 }
    );
    expect(publisher.handleSessions).toHaveBeenCalledWith([{ id: 'ses_1', status: 'idle' }], ctx);
  });

  it('polls only the answered session status between the initial and final tray reads', async () => {
    const publisher = makePublisher();
    const waitingRows = [{ id: 'ses_1', status: 'permission' }];
    const settledRows = [{ id: 'ses_1', status: 'idle' }];
    const fetchRows = vi
      .fn(async () => waitingRows)
      .mockResolvedValueOnce(waitingRows)
      .mockResolvedValueOnce(settledRows);
    const fetchSessionStatus = vi
      .fn(async () => 'permission')
      .mockResolvedValueOnce('permission')
      .mockResolvedValueOnce('idle');
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep,
        pollIntervalMs: 1000,
        maxPollIntervalMs: 8000,
        deadlineMs: 10_000,
        random: () => 0.5,
      }
    );
    // Initial tray read + one final authoritative read; every wait tick is a
    // targeted status read rather than another full roster query.
    expect(fetchRows).toHaveBeenCalledTimes(2);
    expect(fetchSessionStatus).toHaveBeenCalledTimes(2);
    expect(fetchSessionStatus).toHaveBeenNthCalledWith(1, 'ses_1');
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(call => call[0])).toEqual([1000, 2000]);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(2);
    expect(publisher.handleSessions).toHaveBeenLastCalledWith(settledRows, ctx);
  });

  it('treats a null status read as settled and publishes one final tray read', async () => {
    const publisher = makePublisher();
    const waitingRows = [{ id: 'ses_1', status: 'permission' }];
    const settledRows = [{ id: 'ses_1', status: 'idle' }];
    const fetchRows = vi.fn().mockResolvedValueOnce(waitingRows).mockResolvedValueOnce(settledRows);
    const fetchSessionStatus = vi.fn(async () => null);
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { fetchRows, fetchSessionStatus, createPublisher: () => publisher, sleep, random: () => 0.5 }
    );
    expect(fetchRows).toHaveBeenCalledTimes(2);
    expect(fetchSessionStatus).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(2);
    expect(publisher.handleSessions).toHaveBeenLastCalledWith(settledRows, ctx);
  });

  it('stops at the deadline without another full tray read while the session still waits', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi.fn(async () => rows);
    const fetchSessionStatus = vi.fn(async () => 'permission');
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep,
        pollIntervalMs: 1000,
        maxPollIntervalMs: 8000,
        deadlineMs: 3000,
        random: () => 0.5,
      }
    );
    // t=0 full read, then waits 1 s + 2 s; the 3 s budget ends polling.
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(fetchSessionStatus).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(call => call[0])).toEqual([1000, 2000]);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
  });

  it('uses exponential backoff with bounded jitter clamped to the deadline', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi.fn(async () => rows);
    const fetchSessionStatus = vi.fn(async () => 'permission');
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep,
        pollIntervalMs: 1000,
        maxPollIntervalMs: 8000,
        deadlineMs: 7000,
        // Clamped to 0: the -25% jitter boundary.
        random: () => -1,
      }
    );
    // 750 + 1500 + 3000 = 5250, then 1750 to land exactly on the 7000 ms budget.
    expect(sleep.mock.calls.map(call => call[0])).toEqual([750, 1500, 3000, 1750]);
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
  });

  it('caps the jittered backoff at maxPollIntervalMs', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi.fn(async () => rows);
    const fetchSessionStatus = vi.fn(async () => 'permission');
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep,
        pollIntervalMs: 1000,
        maxPollIntervalMs: 2500,
        deadlineMs: 10_000,
        // Clamped to 1: the +25% jitter boundary must not exceed the cap.
        random: () => 2,
      }
    );
    expect(sleep.mock.calls.map(call => call[0])).toEqual([1250, 2500, 2500, 2500, 1250]);
    expect(fetchRows).toHaveBeenCalledTimes(1);
  });

  it('uses cliSessionsV2.getPreviewStatus for the targeted status polls by default', async () => {
    const publisher = makePublisher();
    const waitingRows = [{ id: 'ses_1', status: 'permission' }];
    const settledRows = [{ id: 'ses_1', status: 'idle' }];
    listActiveSessionsQuery
      .mockResolvedValueOnce({ sessions: waitingRows })
      .mockResolvedValueOnce({ sessions: settledRows });
    getPreviewStatusQuery
      .mockResolvedValueOnce({ status: 'permission' })
      .mockResolvedValueOnce({ status: 'idle' });
    createGlanceablePublisher.mockReturnValue(publisher);
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { sleep, pollIntervalMs: 1000, deadlineMs: 10_000, random: () => 0.5 }
    );
    expect(getPreviewStatusQuery).toHaveBeenCalledWith({ session_id: 'ses_1' });
    expect(getPreviewStatusQuery).toHaveBeenCalledTimes(2);
    expect(getSessionQuery).not.toHaveBeenCalled();
    expect(listActiveSessionsQuery).toHaveBeenCalledTimes(2);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(2);
  });

  it('stops on a fetch error without publishing fabricated data', async () => {
    const publisher = makePublisher();
    const fetchRows = vi.fn(async () => {
      throw new Error('offline');
    });
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { fetchRows, createPublisher: () => publisher, sleep: vi.fn() }
    );
    expect(publisher.handleSessions).not.toHaveBeenCalled();
  });

  it('keeps the last real snapshot when the final tray fetch fails', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi
      .fn()
      .mockResolvedValueOnce(rows)
      .mockRejectedValueOnce(new Error('offline'));
    const fetchSessionStatus = vi.fn(async () => 'idle');
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep: vi.fn(() => Promise.resolve()),
        random: () => 0.5,
      }
    );
    expect(fetchRows).toHaveBeenCalledTimes(2);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledWith(rows, ctx);
  });

  it('stops on a status read error without another full tray fetch', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi.fn(async () => rows);
    const fetchSessionStatus = vi.fn(async () => {
      throw new Error('offline');
    });
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep,
        random: () => 0.5,
      }
    );
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(fetchSessionStatus).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
  });

  it('aborts polling without fetching when the local scope changes during a wait', async () => {
    const publisher = makePublisher();
    const rows = [{ id: 'ses_1', status: 'permission' }];
    const fetchRows = vi.fn(async () => rows);
    const fetchSessionStatus = vi.fn(async () => 'permission');
    const sleep = vi.fn(async () => {
      adoptGlanceableScopeKey('terminal:signed_out');
    });
    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      {
        fetchRows,
        fetchSessionStatus,
        createPublisher: () => publisher,
        sleep,
        random: () => 0.5,
      }
    );
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(fetchSessionStatus).not.toHaveBeenCalled();
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
    expect(publisher.redraw).not.toHaveBeenCalled();
  });

  it('refetches the tray through the shared tray input and the shared publisher', async () => {
    const publisher = makePublisher();
    const sessions = [{ id: 'ses_1', status: 'idle' }];
    listActiveSessionsQuery.mockResolvedValue({ sessions });
    createGlanceablePublisher.mockReturnValue(publisher);
    await refreshGlanceableSnapshot({
      userId: 'user_1',
      organizationId: 'org_9',
      answeredKiloSessionId: 'ses_1',
      askEnded: true,
    });
    expect(buildActiveSessionsTrayInput).toHaveBeenCalledWith('org_9');
    expect(listActiveSessionsQuery).toHaveBeenCalledWith(buildActiveSessionsTrayInput('org_9'));
    expect(createGlanceablePublisher).toHaveBeenCalledTimes(1);
    expect(publisher.handleSessions).toHaveBeenCalledWith(sessions, {
      userId: 'user_1',
      organizationId: 'org_9',
    });
  });

  it('tells the publisher to skip the answered session so a stale row cannot re-offer it', async () => {
    const publisher = makePublisher();
    listActiveSessionsQuery.mockResolvedValue({
      sessions: [
        // The tray can still report the answered session as waiting while the
        // control plane's status sync lands, and it is usually the oldest row.
        { id: 'ses_1', status: 'permission' },
        { id: 'ses_2', status: 'permission' },
      ],
    });
    createGlanceablePublisher.mockReturnValue(publisher);

    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: true },
      { sleep: vi.fn(), deadlineMs: 0 }
    );

    expect(createGlanceablePublisher).toHaveBeenCalledWith({
      context: { userId: 'user_1', organizationId: null },
      skipWaitingAskSessionId: 'ses_1',
      // The refresh awaits the binding itself and redraws; its publisher is
      // thrown away, so it must not leave a listener behind.
      redrawOnAskBound: false,
      replayOnSignOutCleared: false,
    });
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
  });

  it('skips nothing when the action left the ask waiting', async () => {
    const publisher = makePublisher();
    listActiveSessionsQuery.mockResolvedValue({
      sessions: [{ id: 'ses_1', status: 'permission' }],
    });
    createGlanceablePublisher.mockReturnValue(publisher);

    await refreshGlanceableSnapshot(
      { userId: 'user_1', organizationId: null, answeredKiloSessionId: 'ses_1', askEnded: false },
      { sleep: vi.fn(), deadlineMs: 0 }
    );

    // The row of a retryable failure is not stale: the retry has to re-select
    // the same session, so the refresh passes no skip at all.
    expect(createGlanceablePublisher).toHaveBeenCalledWith({
      context: { userId: 'user_1', organizationId: null },
      skipWaitingAskSessionId: undefined,
      redrawOnAskBound: false,
      replayOnSignOutCleared: false,
    });
    expect(publisher.handleSessions).toHaveBeenCalledTimes(1);
  });
});
