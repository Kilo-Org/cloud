import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type { ControlPlaneEvent } from '../../src/shared/control-plane-protocol.js';
import { resolveControlPlaneTimers } from '../../src/shared/control-plane-timers.js';
import type { SandboxStatusSnapshot } from '../../src/shared/sandbox-status.js';
import { setEnv } from './helpers/sandbox-control.js';
import {
  TEST_SESSION_INGEST_LIVE_STATE_KEY,
  type TestSessionIngestLiveState,
} from './helpers/session-ingest-double.js';
import { seedRegistration } from './helpers/seed-registration.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;
const scaledTimers = resolveControlPlaneTimers({ CONTROL_PLANE_TIMER_DIVISOR: '10' }).session;
const realSetTimeout = globalThis.setTimeout;
const realDateNow = Date.now;

async function fixture(organizationId?: string) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const stub = sessions.getByName(sessionId);
  await runInDurableObject(stub, instance => {
    setEnv(instance, { CONTROL_PLANE_TIMER_DIVISOR: '10' });
  });
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: 'live-state-user',
        createdOnPlatform: 'cloud-agent-web',
        ...(organizationId === undefined ? {} : { orgId: organizationId }),
      },
      auth: { kiloSessionId, kilocodeToken: 'test-token' },
      agent: { mode: 'code', model: 'test/model' },
      workspace: { sandboxId },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare' },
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
    },
  });
  return { stub, sessionId, kiloSessionId };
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

// Polls with real timers so it can wait on Durable Object I/O and events while
// a test has fake timers installed for the object's own deadlines.
async function waitFor(
  check: () => Promise<boolean>,
  message: string,
  timeoutMs = 3_000
): Promise<void> {
  const started = realDateNow();
  while (realDateNow() - started < timeoutMs) {
    if (await check()) return;
    await new Promise(resolve => realSetTimeout(resolve, 20));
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

  it('does not open the status proxy from a bootstrap read while the sandbox has no allocation', async () => {
    const { stub } = await fixture();
    const statusStreamFetches = await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      const urls: string[] = [];
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          urls.push(request.url);
          return new Response('Sandbox not allocated', { status: 409 });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      await (
        instance as unknown as { getSandboxStatus: () => Promise<unknown> }
      ).getSandboxStatus();
      return urls.filter(url => url.includes('status-stream'));
    });

    expect(statusStreamFetches).toEqual([]);
  });

  it('keeps the status proxy attempt from a bootstrap read when the snapshot read fails', async () => {
    const { stub } = await fixture();
    const statusStreamFetches = await runInDurableObject(stub, async (instance, state) => {
      const chat = new WebSocketPair();
      state.acceptWebSocket(chat[1], ['stream']);
      const urls: string[] = [];
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async (request: Request) => {
          urls.push(request.url);
          return new Response('Sandbox not allocated', { status: 409 });
        },
        getStatusSnapshot: async () => {
          throw new Error('Snapshot unavailable');
        },
      });
      await (
        instance as unknown as { getSandboxStatus: () => Promise<unknown> }
      ).getSandboxStatus();
      await waitFor(async () => urls.length > 0, 'the status proxy attempt');
      return urls.filter(url => url.includes('status-stream'));
    });

    expect(statusStreamFetches).toHaveLength(1);
  });

  it('publishes live sandbox status to an open chat when the sandbox is prepared', async () => {
    const { stub } = await fixture();
    const allocated: SandboxStatusSnapshot = {
      status: 'active',
      provider: 'Cloudflare Containers',
      observedAt: 1,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: 300_000,
      estimatedSleepAt: null,
    };
    const { statusStreamFetches, published } = await runInDurableObject(
      stub,
      async (instance, state) => {
        const chat = new WebSocketPair();
        state.acceptWebSocket(chat[1], ['stream']);
        let sandboxSide: WebSocket | null = null;
        const urls: string[] = [];
        (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
          fetch: async (request: Request) => {
            urls.push(request.url);
            const upstream = new WebSocketPair();
            sandboxSide = upstream[1];
            sandboxSide.accept();
            return new Response(null, { status: 101, webSocket: upstream[0] });
          },
          getStatusSnapshot: async () => allocated,
        });
        const session = instance as unknown as {
          applyView: (view: unknown) => Promise<void>;
          sandboxStatusSubscription: WebSocket | null;
        };

        // The first preparation is the moment the sandbox claims this chat's owner.
        // Nothing else happens here: no page read, focus change or reconnect.
        await session.applyView({ state: 'preparing', attemptId: 'attempt-1' });
        await waitFor(async () => session.sandboxStatusSubscription !== null, 'the status proxy');
        if (sandboxSide === null) throw new Error('Missing sandbox side socket');
        (sandboxSide as WebSocket).send(
          JSON.stringify({ streamEventType: 'cloud.sandbox.status', data: allocated })
        );
        const liveState = async () =>
          (await state.storage.get<TestSessionIngestLiveState[]>(
            TEST_SESSION_INGEST_LIVE_STATE_KEY
          )) ?? [];
        await waitFor(
          async () => (await liveState()).some(entry => entry.kind === 'sandbox-status'),
          'the published sandbox status'
        );
        const sandboxStatus = (await liveState()).filter(entry => entry.kind === 'sandbox-status');
        session.sandboxStatusSubscription?.close(1000, 'test finished');
        return {
          statusStreamFetches: urls.filter(url => url.includes('status-stream')),
          published: sandboxStatus.map(entry => entry.sandbox),
        };
      }
    );

    expect(statusStreamFetches).toHaveLength(1);
    expect(published).toEqual([allocated]);
  });

  it.each([
    {
      status: 409,
      body: 'Sandbox not allocated',
      message: 'Sandbox status stream waits for an allocation',
      outcome: 'not_allocated',
    },
    {
      status: 403,
      body: 'Sandbox owner mismatch',
      message: 'Sandbox status stream unavailable',
      outcome: 'unavailable',
    },
  ])(
    'classifies a status upgrade refused with $status as $outcome',
    async ({ status, body, message, outcome }) => {
      const { stub } = await fixture();
      await runInDurableObject(stub, async (instance, state) => {
        const chat = new WebSocketPair();
        state.acceptWebSocket(chat[1], ['stream']);
        (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
          fetch: async () => new Response(body, { status }),
          getStatusSnapshot: async () => unavailableSnapshot,
        });
        const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
        const info = vi.spyOn(logger, 'info');
        const warn = vi.spyOn(logger, 'warn');
        try {
          await (
            instance as unknown as { openSandboxStatusSubscription: () => Promise<void> }
          ).openSandboxStatusSubscription();
          // A sandbox with no owner has nothing to stream, so it is not a failure; a named
          // owner that does not match stays a warned failure.
          expect(withFields.mock.calls.map(([fields]) => fields)).toContainEqual(
            expect.objectContaining({ event: 'cloud_sandbox_status_proxy', outcome })
          );
          const reported = status === 409 ? info : warn;
          const silent = status === 409 ? warn : info;
          expect(reported).toHaveBeenCalledWith(message);
          expect(silent).not.toHaveBeenCalledWith(message);
          expect(
            (instance as unknown as { sandboxStatusSubscription: WebSocket | null })
              .sandboxStatusSubscription
          ).toBeNull();
        } finally {
          info.mockRestore();
          warn.mockRestore();
          withFields.mockRestore();
        }
      });
    }
  );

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
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        const chat = new WebSocketPair();
        state.acceptWebSocket(chat[1], ['stream']);
        let closeSpy: ReturnType<typeof vi.spyOn> | null = null;
        (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
          fetch: async () => {
            await new Promise(resolve =>
              setTimeout(resolve, scaledTimers.sandboxStatusOpenDeadlineMs + 200)
            );
            const upstream = new WebSocketPair();
            closeSpy = vi.spyOn(upstream[0], 'close');
            return new Response(null, { status: 101, webSocket: upstream[0] });
          },
          getStatusSnapshot: async () => unavailableSnapshot,
        });
        const opening = (
          instance as unknown as { openSandboxStatusSubscription: () => Promise<void> }
        ).openSandboxStatusSubscription();
        await vi.advanceTimersByTimeAsync(scaledTimers.sandboxStatusOpenDeadlineMs);
        await opening;
        expect(closeSpy).toBeNull();
        await vi.advanceTimersByTimeAsync(200);
        await vi.advanceTimersByTimeAsync(0);
        expect(closeSpy).not.toBeNull();
        expect(closeSpy).toHaveBeenCalled();
        expect(
          (instance as unknown as { sandboxStatusSubscription: WebSocket | null })
            .sandboxStatusSubscription
        ).toBeNull();
      } finally {
        vi.useRealTimers();
      }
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

  it('closes the status proxy when a recheck pass finds only closed or lazily closed viewers', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      const closedChat = new WebSocketPair();
      state.acceptWebSocket(closedChat[1], ['stream']);
      (instance as unknown as { sandboxPeerFor: unknown }).sandboxPeerFor = () => ({
        fetch: async () => {
          const upstream = new WebSocketPair();
          return new Response(null, { status: 101, webSocket: upstream[0] });
        },
        getStatusSnapshot: async () => unavailableSnapshot,
      });
      const session = instance as unknown as {
        openSandboxStatusSubscription: () => Promise<void>;
        recheckUtsSocketLiveness: () => Promise<void>;
        sandboxStatusSubscription: WebSocket | null;
      };
      await session.openSandboxStatusSubscription();
      expect(session.sandboxStatusSubscription).not.toBeNull();

      // A server-initiated or lazy close delivers no webSocketClose event.
      closedChat[1].close(1000, 'viewer closed');
      await session.recheckUtsSocketLiveness();

      expect(session.sandboxStatusSubscription).toBeNull();
    });
  });

  it('settles a cancelled status reopen and does not open it again', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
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

        await vi.advanceTimersByTimeAsync(scaledTimers.sandboxStatusReopenDelayMs + 200);
        await vi.advanceTimersByTimeAsync(0);
        expect(statusStreamFetches).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  }, 15_000);

  it('settles a pending status reopen on session teardown', async () => {
    const { stub } = await fixture();
    const statusStreamFetches: string[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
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

        await vi.advanceTimersByTimeAsync(scaledTimers.sandboxStatusReopenDelayMs + 200);
        await vi.advanceTimersByTimeAsync(0);
        expect(statusStreamFetches).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  }, 15_000);

  it('reopens the status proxy once when the reopen delay elapses', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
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

        await vi.advanceTimersByTimeAsync(scaledTimers.sandboxStatusReopenDelayMs);
        await vi.advanceTimersByTimeAsync(0);
        await waitFor(async () => statusStreamFetches.length === 2, 'the reopen');
        expect(session.sandboxStatusSubscription).not.toBeNull();
        expect(session.sandboxStatusRetryTimer).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  }, 15_000);

  it('does not arm an alarm for a due activity window without a registration', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.put('background_activity_publish_window', {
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
    const { stub, kiloSessionId } = await fixture();

    await runInDurableObject(stub, async (instance, state) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        const liveState = async () =>
          (await state.storage.get<TestSessionIngestLiveState[]>(
            TEST_SESSION_INGEST_LIVE_STATE_KEY
          )) ?? [];
        const activity = async () =>
          (await liveState()).filter(entry => entry.kind === 'background-activity');

        await instance.onEvents({ events: [nativeEvent(kiloSessionId, 'session.shell.started')] });
        await waitFor(
          async () => (await activity()).length > 0,
          'the leading activity publication'
        );
        expect((await activity()).every(entry => entry.kiloUserId === 'live-state-user')).toBe(
          true
        );

        // A second native event inside the coalescing window is suppressed.
        await instance.onEvents({ events: [nativeEvent(kiloSessionId, 'session.shell.ended')] });
        await vi.advanceTimersByTimeAsync(200);
        expect(await activity()).toHaveLength(1);

        // The alarm pass after the window publishes the trailing invalidation.
        await vi.advanceTimersByTimeAsync(1_100);
        await instance.alarm();
        await waitFor(
          async () => (await activity()).length === 2,
          'the trailing activity publication'
        );

        // A non-activity native event publishes nothing.
        await instance.onEvents({ events: [nativeEvent(kiloSessionId, 'session.text.delta')] });
        await vi.advanceTimersByTimeAsync(200);
        expect(await activity()).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
