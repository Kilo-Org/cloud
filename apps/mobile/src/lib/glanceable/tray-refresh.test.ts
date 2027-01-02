/* eslint-disable require-await -- the fake tray fetch and ask read settle without await */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildOpaqueScopeKey,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import { type GlanceableSink } from './sink-registry';

const { queryActiveSessions, cloudAgentConnectionId } = vi.hoisted(() => ({
  queryActiveSessions: vi.fn(),
  cloudAgentConnectionId: 'cloud-agent',
}));

vi.mock('@/lib/active-sessions-live', () => ({
  CLOUD_AGENT_CONNECTION_ID: cloudAgentConnectionId,
  buildActiveSessionsTrayInput: (organizationId: string | null | undefined) => ({
    organizationId,
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: { activeSessions: { list: { query: queryActiveSessions } } },
}));
vi.mock('./ack-hydration', () => ({
  whenGlanceableAckHydrationSettled: () => Promise.resolve(),
}));
// The ack store resolves answered raises; these cases are about the frame
// writes, so every row keeps the status the tray reported.
vi.mock('./attention-rows', () => ({
  resolveAnsweredRaises: (rows: unknown[]) => rows,
}));
// The publisher's title helper drags the app's i18n and styling modules into
// this frame-writing suite; the title does not affect the cases here.
vi.mock('./newest-session', () => ({
  newestSessionTitle: () => 'Session title',
}));

const signOutState = await import('@/lib/auth/sign-out-state');

const { publishTrayOnce } = await import('./tray-refresh');
const askBinding = await import('./ask-binding');
const { writeSignedOutSnapshotAndEnd } = await import('./cleanup');
const { _resetGlanceablePersistForTests } = await import('./persist');
const { registerGlanceableSink, unregisterGlanceableSink } = await import('./sink-registry');
const waitingAsk = await import('./waiting-ask');

const CTX = { userId: 'u1', organizationId: null };
const ASK_TIME = '2026-01-01T00:00:00.000Z';
const SCOPE_KEY = buildOpaqueScopeKey(CTX);
const CLOUD_PERMISSION_ROW = {
  id: 'ses_1',
  status: 'permission',
  statusUpdatedAt: ASK_TIME,
  connectionId: cloudAgentConnectionId,
};
const QUESTION_ROW = {
  id: 'ses_1',
  status: 'question',
  statusUpdatedAt: ASK_TIME,
  connectionId: cloudAgentConnectionId,
};
const NON_CLOUD_PERMISSION_ROW = {
  id: 'ses_1',
  status: 'permission',
  statusUpdatedAt: ASK_TIME,
  connectionId: 'cli_conn_1',
};

const store = new Map<string, string>();
const secureStoreMock = {
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
  }),
};

type WrittenFrame = {
  snapshot: GlanceableAgentsSnapshot;
  ask: ReturnType<typeof waitingAsk.getWaitingAsk>;
};

/** A registered sink that records every publish frame and what the ask read at draw time. */
function makeRecordingSink(overrides: Partial<GlanceableSink> = {}): {
  sink: GlanceableSink;
  frames: WrittenFrame[];
} {
  const frames: WrittenFrame[] = [];
  const sink: GlanceableSink = {
    publish(snapshot) {
      frames.push({ snapshot, ask: waitingAsk.getWaitingAsk() });
    },
    startOrUpdate() {
      // The publish call already recorded the frame.
    },
    endImmediate() {
      // The fake owns no native surface.
    },
    ...overrides,
  };
  return { sink, frames };
}

function binding(permissionId: string, cloudAgentSessionId = 'agent_1') {
  return { permissionId, cloudAgentSessionId };
}

/** A read the case settles by hand, with a signal for when the bind started. */
function deferredRead(): {
  read: () => Promise<{ permissionId: string; cloudAgentSessionId: string } | null>;
  started: Promise<undefined>;
  resolve: (permissionId: string | null) => void;
} {
  const pending = Promise.withResolvers<{
    permissionId: string;
    cloudAgentSessionId: string;
  } | null>();
  const started = Promise.withResolvers<undefined>();
  return {
    read: async () => {
      started.resolve(undefined);
      return pending.promise;
    },
    started: started.promise,
    resolve: permissionId => {
      pending.resolve(permissionId === null ? null : binding(permissionId));
    },
  };
}

let registered: GlanceableSink | null = null;

function register(sink: GlanceableSink): void {
  registered = sink;
  registerGlanceableSink(sink);
}

beforeEach(() => {
  waitingAsk._resetWaitingAskForTests();
  waitingAsk._setSecureStoreForTests(secureStoreMock);
  askBinding._resetAskBindingForTests();
  _resetGlanceablePersistForTests();
  store.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  if (registered !== null) {
    unregisterGlanceableSink(registered);
    registered = null;
  }
  waitingAsk._resetWaitingAskForTests();
  askBinding._resetAskBindingForTests();
  _resetGlanceablePersistForTests();
  store.clear();
});

describe('publishTrayOnce', () => {
  it('writes a second frame only when the cloud permission ask binds during the run', async () => {
    queryActiveSessions.mockResolvedValue({ sessions: [CLOUD_PERMISSION_ROW] });
    const read = deferredRead();
    askBinding._setAskBindingForTests({ read: read.read });
    const { sink, frames } = makeRecordingSink();
    register(sink);

    const run = publishTrayOnce(CTX);
    await read.started;
    // The first draw happened before the binding landed, so Approve is not
    // offered yet.
    expect(frames).toHaveLength(1);
    expect(frames[0]?.ask?.boundPermissionId).toBeNull();

    read.resolve('perm_1');
    await run;

    expect(frames).toHaveLength(2);
    const [first, second] = frames;
    if (first === undefined || second === undefined) {
      throw new Error('expected two frames');
    }
    expect(second.ask).toMatchObject({
      kiloSessionId: 'ses_1',
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
    });
    expect(second.snapshot.revision).toBeGreaterThan(first.snapshot.revision);
    expect(askBinding._askBoundListenerCountForTests()).toBe(0);
  });

  it.each([
    ['a question ask', QUESTION_ROW],
    ['a non-cloud permission ask', NON_CLOUD_PERMISSION_ROW],
  ])('writes one frame for %s, which never binds', async (_label, row) => {
    queryActiveSessions.mockResolvedValue({ sessions: [row] });
    const read = vi.fn(async () => binding('perm_1'));
    askBinding._setAskBindingForTests({ read });
    const { sink, frames } = makeRecordingSink();
    register(sink);

    await publishTrayOnce(CTX);

    expect(read).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
  });

  it('writes one frame when the permission ask is already bound before the run', async () => {
    queryActiveSessions.mockResolvedValue({ sessions: [CLOUD_PERMISSION_ROW] });
    const read = vi.fn(async () => binding('perm_2'));
    askBinding._setAskBindingForTests({ read });
    waitingAsk.recordWaitingAsk({
      kiloSessionId: 'ses_1',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: SCOPE_KEY,
      organizationId: null,
      userId: 'u1',
      recordedAt: 1,
      statusUpdatedAt: ASK_TIME,
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
    });
    const { sink, frames } = makeRecordingSink();
    register(sink);

    await publishTrayOnce(CTX);

    expect(read).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.ask).toMatchObject({
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
    });
  });

  it('writes one frame when the binding read fails', async () => {
    queryActiveSessions.mockResolvedValue({ sessions: [CLOUD_PERMISSION_ROW] });
    askBinding._setAskBindingForTests({
      read: async () => {
        throw new Error('control plane unavailable');
      },
    });
    const { sink, frames } = makeRecordingSink();
    register(sink);

    await publishTrayOnce(CTX);

    expect(frames).toHaveLength(1);
    expect(frames[0]?.ask?.boundPermissionId).toBeNull();
  });

  it('publishes an empty tray once', async () => {
    queryActiveSessions.mockResolvedValue({ sessions: [] });
    const { sink, frames } = makeRecordingSink();
    register(sink);

    await publishTrayOnce(CTX);

    expect(frames).toHaveLength(1);
  });

  it('rejects a failed tray fetch before any sink write', async () => {
    queryActiveSessions.mockRejectedValue(new Error('offline'));
    const { sink, frames } = makeRecordingSink();
    register(sink);

    await expect(publishTrayOnce(CTX)).rejects.toThrow('offline');
    expect(frames).toHaveLength(0);
    expect(askBinding._askBoundListenerCountForTests()).toBe(0);
  });

  it('keeps the surfaces blank when the account signed out during the read', async () => {
    const pending = Promise.withResolvers<{ sessions: (typeof CLOUD_PERMISSION_ROW)[] }>();
    queryActiveSessions.mockReturnValue(pending.promise);
    const { sink, frames } = makeRecordingSink();
    register(sink);

    const run = publishTrayOnce(CTX);
    // The publisher was constructed before the read, so this blank gates it.
    writeSignedOutSnapshotAndEnd();
    pending.resolve({ sessions: [CLOUD_PERMISSION_ROW] });
    await run;

    expect(frames.map(frame => frame.snapshot.status)).toEqual(['signed_out']);
  });

  it('waits for native start and terminal submission before resolving', async () => {
    queryActiveSessions.mockResolvedValue({ sessions: [] });
    const start = Promise.withResolvers<undefined>();
    const terminal = Promise.withResolvers<undefined>();
    const { sink } = makeRecordingSink({
      waitForNativeStart: () => start.promise,
      waitForNativeTerminal: () => terminal.promise,
    });
    register(sink);

    let settled = false;
    const run = (async () => {
      await publishTrayOnce(CTX);
      settled = true;
    })();
    await vi.waitFor(() => {
      expect(queryActiveSessions).toHaveBeenCalled();
    });
    expect(settled).toBe(false);
    start.resolve(undefined);
    await Promise.resolve();
    expect(settled).toBe(false);

    terminal.resolve(undefined);
    await run;
    expect(settled).toBe(true);
  });

  it('leaves no sign-out listener behind after a run, failed or not', async () => {
    const before = signOutState._signOutActiveListenerCountForTests();
    queryActiveSessions.mockRejectedValueOnce(new Error('offline'));
    await expect(publishTrayOnce(CTX)).rejects.toThrow('offline');
    expect(signOutState._signOutActiveListenerCountForTests()).toBe(before);

    queryActiveSessions.mockResolvedValue({ sessions: [CLOUD_PERMISSION_ROW] });
    const { sink } = makeRecordingSink();
    register(sink);
    await publishTrayOnce(CTX);
    expect(signOutState._signOutActiveListenerCountForTests()).toBe(before);
  });

  it('rejects on a native failure and leaves no ask-bound listener behind', async () => {
    queryActiveSessions.mockResolvedValue({ sessions: [] });
    const { sink, frames } = makeRecordingSink({
      waitForNativeTerminal: async () => {
        throw new Error('native submission failed');
      },
    });
    register(sink);

    await expect(publishTrayOnce(CTX)).rejects.toThrow('native submission failed');
    expect(frames).toHaveLength(1);
    expect(askBinding._askBoundListenerCountForTests()).toBe(0);

    // A binding landing after the run must not redraw the finished run.
    askBinding._setAskBindingForTests({ read: async () => binding('perm_1') });
    askBinding.recordSelectedAsk({
      kiloSessionId: 'ses_1',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: SCOPE_KEY,
      organizationId: null,
      userId: 'u1',
      recordedAt: 1,
      statusUpdatedAt: ASK_TIME,
      boundPermissionId: null,
    });
    await askBinding.whenAskBindingSettled();
    expect(frames).toHaveLength(1);
  });
});
