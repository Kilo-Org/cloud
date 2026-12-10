import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type { ControlPlaneEvent } from '../../src/shared/control-plane-protocol.js';
import {
  TEST_SESSION_INGEST_LIVE_STATE_KEY,
  type TestSessionIngestLiveState,
} from './helpers/session-ingest-double.js';
import { seedRegistration } from './helpers/seed-registration.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

async function fixture(organizationId?: string) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const stub = sessions.getByName(sessionId);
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

async function recorded(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, async (_instance, state) => {
    return (
      (await state.storage.get<TestSessionIngestLiveState[]>(TEST_SESSION_INGEST_LIVE_STATE_KEY)) ??
      []
    );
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
    const { stub, kiloSessionId } = await fixture();

    await stub.onEvents({ events: [nativeEvent(kiloSessionId, 'session.shell.started')] });
    await waitFor(
      async () => (await recorded(stub)).some(entry => entry.kind === 'background-activity'),
      'the leading activity publication'
    );
    expect(
      (await recorded(stub))
        .filter(entry => entry.kind === 'background-activity')
        .every(entry => entry.kiloUserId === 'live-state-user')
    ).toBe(true);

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
});
