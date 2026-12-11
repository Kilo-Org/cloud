import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type { ControlPlaneEvent } from '../../src/shared/control-plane-protocol.js';
import { createSessionLiveStatePublisher } from '../../src/control-plane/session/live-state.js';
import {
  createTestSessionSyncDouble,
  createTestStsDouble,
  readTestSessionSyncMetadata,
  writeTestSessionSyncSummaries,
} from './helpers/session-sync-double.js';
import { seedRegistration } from './helpers/seed-registration.js';

/**
 * The Session DO publishes through one bounded HTTP POST now, which a Workers-runtime test cannot
 * send to a real Session Ingest. Install the real publisher with a recording sink instead: the
 * coalescing window, the alarm edges and the session-do wiring stay production code.
 */
const TEST_LIVE_STATE_KEY = 'test:session-live-state:publications';

type RecordedLiveState = {
  kind: 'wakeup' | 'background-activity' | 'sandbox-status' | 'roster';
  cloudAgentSessionId: string;
  worktreeId?: string | null;
  sandbox?: unknown;
};

function toRecorded(update: {
  kind: RecordedLiveState['kind'];
  cloudAgentSessionId: string;
  worktreeId?: string | null;
  sandbox?: unknown;
}): RecordedLiveState {
  return {
    kind: update.kind,
    cloudAgentSessionId: update.cloudAgentSessionId,
    ...('worktreeId' in update ? { worktreeId: update.worktreeId } : {}),
    ...('sandbox' in update ? { sandbox: update.sandbox } : {}),
  };
}

async function installLiveStateRecorder(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.kv.delete(TEST_LIVE_STATE_KEY);
    (instance as unknown as { liveState: unknown }).liveState = createSessionLiveStatePublisher({
      storage: state.storage,
      cloudAgentSessionId: (instance as unknown as { sessionId: string }).sessionId,
      publish: async update => {
        const recorded = state.storage.kv.get<RecordedLiveState[]>(TEST_LIVE_STATE_KEY) ?? [];
        state.storage.kv.put(TEST_LIVE_STATE_KEY, [...recorded, toRecorded(update)]);
      },
      schedule: task => {
        void (instance as unknown as { ctx: DurableObjectState }).ctx.waitUntil(task);
      },
    });
  });
}

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

async function fixture(
  organizationId?: string,
  options: {
    /** The recorder replaces the production publisher; identity tests keep the production one. */
    recorder?: boolean;
    /** The registration workspace; without it the registration names no workspace. */
    workspaceId?: string;
    /** A metadata workspace that differs from the registration's, to discriminate precedence. */
    metadataWorktreeId?: string;
  } = {}
) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const stub = sessions.getByName(sessionId);
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const metadata = parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId,
      userId: 'live-state-user',
      createdOnPlatform: 'cloud-agent-web',
      ...(organizationId === undefined ? {} : { orgId: organizationId }),
    },
    auth: { kiloSessionId, kilocodeToken: 'test-token' },
    agent: { mode: 'code', model: 'test/model' },
    workspace: {
      sandboxId,
      sandboxProvider: 'cloudflare',
      ...(options.metadataWorktreeId === undefined
        ? {}
        : { worktreeId: options.metadataWorktreeId }),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
  // The registration RPC refuses a plain kilo token here (it asks for a runtime credential
  // upgrade), so seed the grouped metadata the Session DO reads directly.
  await runInDurableObject(stub, async (instance, state) => {
    await (instance as unknown as { initialized: Promise<void> }).initialized;
    await state.storage.put('session_metadata', metadata);
    Object.assign(instance, { metadata });
  });
  await seedRegistration(stub, {
    sandboxId,
    spec: {
      sessionId,
      kiloSessionId,
      directory: `/workspace/${sessionId}`,
      attemptId: `${sessionId}-requested`,
    },
    credentials: {
      userId: 'live-state-user',
      kiloSessionId,
      kiloToken: 'test-token',
      scopeId: sessionId,
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    },
  });
  if (options.recorder !== false) await installLiveStateRecorder(stub);
  return { stub, sessionId, kiloSessionId };
}

/**
 * Installs the production publication environment: the real publisher mints an STS token and
 * POSTs the page's frame body, which the supplied fetch double records.
 */
async function installProductionPublisher(
  stub: DurableObjectStub<SandboxSessionV2>,
  posts: unknown[]
): Promise<void> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)) as unknown);
      return new Response(null, { status: 204 });
    })
  );
  await runInDurableObject(stub, async instance => {
    await (instance as unknown as { initialized: Promise<void> }).initialized;
    (instance as unknown as { env: Record<string, unknown> }).env = {
      ...(instance as unknown as { env: Record<string, unknown> }).env,
      KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
      STS: createTestStsDouble(),
    };
  });
}

function nativeEvent(kiloSessionId: string, type: string): ControlPlaneEvent {
  return {
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: `evt_${crypto.randomUUID()}`,
        type,
        data: { sessionID: kiloSessionId },
      },
    },
  };
}

async function recorded(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, async (_instance, state) => {
    return state.storage.kv.get<RecordedLiveState[]>(TEST_LIVE_STATE_KEY) ?? [];
  });
}

async function waitFor(
  check: () => Promise<boolean>,
  message: string,
  timeoutMs = 3_000
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

describe('session live-state publications', () => {
  const unavailableSnapshot = {
    status: 'unknown' as const,
    provider: 'Unknown' as const,
    observedAt: 1,
    detailCode: 'status_unavailable' as const,
    inactivityTimeoutMs: null,
    estimatedSleepAt: null,
  };

  it('does not open the status proxy for a bootstrap read with no chat socket', async () => {
    const { stub } = await fixture();
    const statusStreamFetches = await runInDurableObject(stub, async instance => {
      const urls: string[] = [];
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          urls.push(request.url);
          return new Response('not expected', { status: 500 });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      await instance.getSandboxStatus();
      return urls.filter(url => url.includes('status-stream'));
    });

    expect(statusStreamFetches).toEqual([]);
  });

  it('opens the status proxy for a browser terminal socket with no chat', async () => {
    const { stub } = await fixture();
    const statusStreamFetches = await runInDurableObject(stub, async (instance, state) => {
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], ['terminal']);
      pair[1].serializeAttachment({
        role: 'browser',
        ptyId: 'pty_test',
        bridgeGeneration: crypto.randomUUID(),
        wrapperInstanceId: 'wrapper-1',
      });
      const urls: string[] = [];
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          urls.push(request.url);
          const upstream = new WebSocketPair();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      await (
        instance as unknown as { openSandboxStatusSubscription: () => Promise<void> }
      ).openSandboxStatusSubscription();
      (
        instance as unknown as { sandboxStatusSubscription: WebSocket | null }
      ).sandboxStatusSubscription?.close(1000, 'test finished');
      return urls.filter(url => url.includes('status-stream'));
    });

    expect(statusStreamFetches).toHaveLength(1);
  });

  it('closes a proxy socket whose upgrade completes after the last chat socket closed', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async instance => {
      const state = (instance as unknown as { ctx: DurableObjectState }).ctx;
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], ['stream']);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async () => {
          await gate;
          const upstream = new WebSocketPair();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      const opening = (
        instance as unknown as {
          openSandboxStatusSubscription: () => Promise<void>;
        }
      ).openSandboxStatusSubscription();
      pair[1].close(1000, 'chat closed');
      release();
      await opening;
      expect(
        (instance as unknown as { sandboxStatusSubscription: WebSocket | null })
          .sandboxStatusSubscription
      ).toBeNull();
    });
  });

  it('closes a status-stream upgrade socket that resolves after the deadline', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      let closeSpy: ReturnType<typeof vi.spyOn> | null = null;
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async () => {
          await new Promise(resolve => setTimeout(resolve, 5_200));
          const upstream = new WebSocketPair();
          closeSpy = vi.spyOn(upstream[0], 'close');
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      await (
        instance as unknown as { openSandboxStatusSubscription: () => Promise<void> }
      ).openSandboxStatusSubscription();
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(closeSpy).not.toBeNull();
      expect(closeSpy).toHaveBeenCalled();
      expect(
        (instance as unknown as { sandboxStatusSubscription: WebSocket | null })
          .sandboxStatusSubscription
      ).toBeNull();
    });
  }, 15_000);

  it('closes the status proxy after closeOrgStreams closes the last chat socket', async () => {
    const organizationId = crypto.randomUUID();
    const { stub } = await fixture(organizationId);
    await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async () => {
          const upstream = new WebSocketPair();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
        release: async () => undefined,
      });
      await (
        instance as unknown as { openSandboxStatusSubscription: () => Promise<void> }
      ).openSandboxStatusSubscription();
      expect(
        (instance as unknown as { sandboxStatusSubscription: WebSocket | null })
          .sandboxStatusSubscription
      ).not.toBeNull();

      (instance as unknown as { metadata: { identity: { orgId: string } } }).metadata = {
        identity: { orgId: organizationId },
      };

      const closed = await (
        instance as unknown as { closeOrgStreams: (id: string) => Promise<number> }
      ).closeOrgStreams(organizationId);
      expect(closed).toBeGreaterThan(0);
      expect(
        (
          instance as unknown as { hasAttendingSandboxSocket: () => boolean }
        ).hasAttendingSandboxSocket()
      ).toBe(false);

      expect(
        (instance as unknown as { sandboxStatusSubscription: WebSocket | null })
          .sandboxStatusSubscription
      ).toBeNull();
    });
  });

  it('settles a cancelled status reopen and does not open it again', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      const statusStreamFetches: string[] = [];
      let sandboxSide: WebSocket | null = null;
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          statusStreamFetches.push(request.url);
          const upstream = new WebSocketPair();
          sandboxSide = upstream[1];
          sandboxSide.accept();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      const session = instance as unknown as {
        openSandboxStatusSubscription: () => Promise<void>;
        closeSandboxStatusSubscriptionIfIdle: () => void;
        sandboxStatusSubscription: WebSocket | null;
        sandboxStatusRetryTimer: ReturnType<typeof setTimeout> | null;
        sandboxStatusRetryResolve: ((fire: boolean) => void) | null;
      };

      await session.openSandboxStatusSubscription();
      expect(statusStreamFetches).toHaveLength(1);

      // The sandbox closes the proxy while the chat socket is still open: one reopen is armed.
      if (sandboxSide === null) throw new Error('Missing sandbox side socket');
      (sandboxSide as WebSocket).close(1000, 'proxy closed');
      await waitFor(async () => session.sandboxStatusRetryTimer !== null, 'the reopen timer');

      // Wrap the promise's own resolver, so a cancel that only clears the timer is visible.
      let settledWith: boolean | undefined;
      const settle = session.sandboxStatusRetryResolve;
      if (settle === null) throw new Error('Missing reopen resolver');
      session.sandboxStatusRetryResolve = fire => {
        settledWith = fire;
        settle(fire);
      };

      // The last chat socket closes inside the reopen delay.
      chat[1].close(1000, 'chat closed');
      session.closeSandboxStatusSubscriptionIfIdle();

      expect(settledWith).toBe(false);
      expect(session.sandboxStatusRetryTimer).toBeNull();
      expect(session.sandboxStatusRetryResolve).toBeNull();

      await new Promise(resolve => setTimeout(resolve, 2_200));
      expect(statusStreamFetches).toHaveLength(1);
    });
  }, 15_000);

  it('settles a pending status reopen on session teardown', async () => {
    const { stub } = await fixture();
    const statusStreamFetches: string[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      let sandboxSide: WebSocket | null = null;
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          statusStreamFetches.push(request.url);
          const upstream = new WebSocketPair();
          sandboxSide = upstream[1];
          sandboxSide.accept();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
        release: async () => undefined,
        getAcceptedHandleIssuerLocator: async () => null,
      });
      const session = instance as unknown as {
        openSandboxStatusSubscription: () => Promise<void>;
        sandboxStatusSubscription: WebSocket | null;
        sandboxStatusRetryTimer: ReturnType<typeof setTimeout> | null;
        sandboxStatusRetryResolve: ((fire: boolean) => void) | null;
      };

      await session.openSandboxStatusSubscription();
      if (sandboxSide === null) throw new Error('Missing sandbox side socket');
      (sandboxSide as WebSocket).close(1000, 'proxy closed');
      await waitFor(async () => session.sandboxStatusRetryTimer !== null, 'the reopen timer');

      let settledWith: boolean | undefined;
      const settle = session.sandboxStatusRetryResolve;
      if (settle === null) throw new Error('Missing reopen resolver');
      session.sandboxStatusRetryResolve = fire => {
        settledWith = fire;
        settle(fire);
      };

      await expect(instance.deleteSession()).resolves.toBe('deleted');

      expect(settledWith).toBe(false);
      expect(session.sandboxStatusRetryTimer).toBeNull();
      expect(session.sandboxStatusRetryResolve).toBeNull();

      await new Promise(resolve => setTimeout(resolve, 2_200));
      expect(statusStreamFetches).toHaveLength(1);
    });
  }, 15_000);

  it('reopens the status proxy once when the reopen delay elapses', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      const statusStreamFetches: string[] = [];
      let sandboxSide: WebSocket | null = null;
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          statusStreamFetches.push(request.url);
          const upstream = new WebSocketPair();
          sandboxSide = upstream[1];
          sandboxSide.accept();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      const session = instance as unknown as {
        openSandboxStatusSubscription: () => Promise<void>;
        sandboxStatusSubscription: WebSocket | null;
        sandboxStatusRetryTimer: ReturnType<typeof setTimeout> | null;
      };

      await session.openSandboxStatusSubscription();
      if (sandboxSide === null) throw new Error('Missing sandbox side socket');
      (sandboxSide as WebSocket).close(1000, 'proxy closed');
      await waitFor(async () => session.sandboxStatusRetryTimer !== null, 'the reopen timer');

      await waitFor(async () => statusStreamFetches.length === 2, 'the reopen');
      expect(session.sandboxStatusSubscription).not.toBeNull();
      expect(session.sandboxStatusRetryTimer).toBeNull();
    });
  }, 15_000);

  it('does not arm an alarm for a due activity window without a registration', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.kv.put('background_activity_publish_window', {
        dueAt: Date.now() - 1_000,
        dirty: true,
      });
      (instance as unknown as { registration: unknown }).registration = null;
      await state.storage.deleteAlarm();
      await (instance as unknown as { alarm: () => Promise<void> }).alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('publishes a leading activity change inside a conversation.event and one trailing edge', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();

    await stub.onEvents({ events: [nativeEvent(kiloSessionId, 'session.shell.started')] });
    await waitFor(
      async () => (await recorded(stub)).some(entry => entry.kind === 'background-activity'),
      'the leading activity publication'
    );
    expect(
      (await recorded(stub)).find(entry => entry.kind === 'background-activity')
        ?.cloudAgentSessionId
    ).toBe(sessionId);

    // A second native event inside the coalescing window is suppressed.
    await stub.onEvents({ events: [nativeEvent(kiloSessionId, 'session.shell.ended')] });
    await new Promise(resolve => setTimeout(resolve, 200));
    const afterLeading = await recorded(stub);
    expect(afterLeading.filter(entry => entry.kind === 'background-activity')).toHaveLength(1);

    // The alarm pass after the window publishes the trailing invalidation.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    await runInDurableObject(stub, instance => instance.alarm());
    await waitFor(
      async () =>
        (await recorded(stub)).filter(entry => entry.kind === 'background-activity').length === 2,
      'the trailing activity publication'
    );

    // A non-activity native event publishes nothing.
    await stub.onEvents({ events: [nativeEvent(kiloSessionId, 'session.text.delta')] });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(
      (await recorded(stub)).filter(entry => entry.kind === 'background-activity')
    ).toHaveLength(2);
  });

  it('publishes a tenant roster trigger once the hosted status is readable', async () => {
    const organizationId = crypto.randomUUID();
    const { stub, sessionId, kiloSessionId } = await fixture(organizationId);
    await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { env: Record<string, unknown> }).env = {
        ...(instance as unknown as { env: Record<string, unknown> }).env,
        SESSION_SYNC: createTestSessionSyncDouble(state.storage),
        STS: createTestStsDouble(),
      };
      await writeTestSessionSyncSummaries(state.storage, [
        {
          sessionID: kiloSessionId,
          tenant: { type: 'organization', id: organizationId },
          title: null,
          status: null,
          statusUpdatedAt: null,
          createdAt: 1,
          updatedAt: 1,
          lastActivityAt: 1,
          cloudAgentSessionId: sessionId,
          createdOnPlatform: 'cloud-agent-web',
        },
      ]);
    });

    const applied = await runInDurableObject(stub, async (instance, state) => {
      await (instance as unknown as { initialized: Promise<void> }).initialized;
      const result = await (
        instance as unknown as {
          mirrorHostedMetadata: (update: unknown) => Promise<unknown>;
        }
      ).mirrorHostedMetadata({
        sessionId: kiloSessionId,
        kiloUserId: 'live-state-user',
        cloudAgentSessionId: sessionId,
        status: 'busy',
        occurredAt: new Date().toISOString(),
        transitionId: '00000000000000000000000000',
      });
      return result;
    });
    expect(applied).toBe(true);
    const metadata = await runInDurableObject(stub, async (_instance, state) =>
      readTestSessionSyncMetadata(state.storage)
    );
    expect(metadata).toContainEqual(
      expect.objectContaining({ sessionID: kiloSessionId, status: 'busy' })
    );

    await waitFor(
      async () => (await recorded(stub)).some(entry => entry.kind === 'roster'),
      'the roster read trigger'
    );
    expect((await recorded(stub)).find(entry => entry.kind === 'roster')).toEqual({
      kind: 'roster',
      cloudAgentSessionId: sessionId,
    });
  });

  it('publishes the registration identity through the production transport', async () => {
    const organizationId = crypto.randomUUID();
    const registrationWorktreeId = `worktree_${crypto.randomUUID()}`;
    const metadataWorktreeId = `worktree_${crypto.randomUUID()}`;
    const { stub, sessionId, kiloSessionId } = await fixture(organizationId, {
      recorder: false,
      workspaceId: registrationWorktreeId,
      metadataWorktreeId,
    });
    const posts: Array<{ identity: Record<string, unknown>; update: Record<string, unknown> }> = [];
    try {
      await installProductionPublisher(stub, posts);
      await runInDurableObject(stub, async instance => {
        (
          instance as unknown as { liveState: { publishRoster: () => void } }
        ).liveState.publishRoster();
      });
      await waitFor(async () => posts.length === 1, 'the production publication');
    } finally {
      vi.unstubAllGlobals();
    }

    // The registration's workspace is authoritative over the metadata snapshot, and the tenant
    // comes from the hydrated metadata.
    expect(posts[0]?.identity).toEqual({
      kiloUserId: 'live-state-user',
      kiloSessionId,
      cloudAgentSessionId: sessionId,
      organizationId,
      worktreeId: registrationWorktreeId,
    });
    expect(posts[0]?.update).toEqual({
      kind: 'roster',
      cloudAgentSessionId: sessionId,
    });
  });

  it('publishes a sandbox frame with the registration worktree for a legacy scope', async () => {
    const registrationWorktreeId = `worktree_${crypto.randomUUID()}`;
    const { stub, sessionId } = await fixture(undefined, {
      recorder: false,
      workspaceId: registrationWorktreeId,
    });
    // The status stream opens, but its request omits the workspace because the credential scope is
    // the session id, not the workspace: the frame must still name the registration's workspace.
    const posts: Array<{ identity: Record<string, unknown>; update: Record<string, unknown> }> = [];
    try {
      await installProductionPublisher(stub, posts);
      await runInDurableObject(stub, async instance => {
        (
          instance as unknown as { onSandboxStatusFrame: (data: unknown) => void }
        ).onSandboxStatusFrame(
          JSON.stringify({ streamEventType: 'cloud.sandbox.status', data: unavailableSnapshot })
        );
      });
      await waitFor(async () => posts.length === 1, 'the sandbox-status publication');
    } finally {
      vi.unstubAllGlobals();
    }

    expect(posts[0]?.identity.worktreeId).toBe(registrationWorktreeId);
    expect(posts[0]?.update).toEqual({
      kind: 'sandbox-status',
      cloudAgentSessionId: sessionId,
      worktreeId: registrationWorktreeId,
      sandbox: unavailableSnapshot,
    });
  });
});
