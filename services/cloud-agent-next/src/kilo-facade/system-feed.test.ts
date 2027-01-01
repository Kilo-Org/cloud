import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { SandboxStatusSnapshot } from '../shared/sandbox-status.js';
import { logger } from '../logger.js';
import type { HostedTenant } from '../hosted-tenant.js';
import { openSystemFeedStream, projectSystemFeedEvent } from './system-feed.js';

const kiloSessionId = 'ses_0123456789abcdefghijklmnop';
const cloudAgentSessionId = `workspace_${'0'.repeat(8)}-0000-0000-0000-000000000000`;

function startingSnapshot(): SandboxStatusSnapshot {
  return {
    status: 'starting',
    provider: 'Cloudflare',
    observedAt: 1_700_000_000_000,
    detailCode: 'sandbox_starting',
    inactivityTimeoutMs: null,
    estimatedSleepAt: null,
  };
}

describe('projectSystemFeedEvent', () => {
  it('projects a preparation step with the public ids and projected payload', () => {
    expect(
      projectSystemFeedEvent(
        'preparing',
        { version: 2, action: 'step_started', step: 'cloning', message: 'Cloning repository' },
        kiloSessionId
      )
    ).toEqual({
      type: 'preparing',
      properties: {
        sessionID: kiloSessionId,
        directory: `/cloud-agent/sessions/${kiloSessionId}`,
        preparation: {
          version: 2,
          action: 'step_started',
          step: 'cloning',
          message: 'Cloning repository',
        },
      },
    });
  });

  it('preserves terminal preparation failure correlation and safeError for replay', () => {
    const preparation = {
      version: 2,
      attemptId: 'attempt_failed_1',
      triggerMessageId: 'msg_failed_1',
      revision: 8,
      timestamp: 1_700_000_000_000,
      step: 'workspace_setup',
      message: 'Preparation snapshot',
      action: 'attempt_snapshot',
      attempt: {
        id: 'attempt_failed_1',
        triggerMessageId: 'msg_failed_1',
        status: 'failed',
        startedAt: 1_700_000_000_000,
        revision: 8,
        completedAt: 1_700_000_000_100,
        safeError: 'workspace_setup_failed',
      },
    };
    expect(projectSystemFeedEvent('preparing', preparation, kiloSessionId)).toEqual({
      type: 'preparing',
      properties: {
        sessionID: kiloSessionId,
        directory: `/cloud-agent/sessions/${kiloSessionId}`,
        preparation,
      },
    });
  });

  it('drops a preparation payload that carries no step', () => {
    expect(projectSystemFeedEvent('preparing', { message: 'no step' }, kiloSessionId)).toBeNull();
    expect(projectSystemFeedEvent('preparing', 'not-an-object', kiloSessionId)).toBeNull();
  });

  it('projects the cloud lifecycle from a cloud.status event and from the connect snapshot', () => {
    const expected = {
      type: 'cloud.status',
      properties: {
        sessionID: kiloSessionId,
        directory: `/cloud-agent/sessions/${kiloSessionId}`,
        cloudStatus: { type: 'preparing', step: 'cloning' },
      },
    };
    expect(
      projectSystemFeedEvent(
        'cloud.status',
        { cloudStatus: { type: 'preparing', step: 'cloning' } },
        kiloSessionId
      )
    ).toEqual(expected);
    expect(
      projectSystemFeedEvent(
        'connected',
        { cloudStatus: { type: 'preparing', step: 'cloning' } },
        kiloSessionId
      )
    ).toEqual(expected);
    expect(projectSystemFeedEvent('connected', {}, kiloSessionId)).toBeNull();
  });

  it('validates the sandbox status snapshot and rejects an invalid one', () => {
    const snapshot = startingSnapshot();
    expect(projectSystemFeedEvent('cloud.sandbox.status', snapshot, kiloSessionId)).toEqual({
      type: 'cloud.sandbox.status',
      properties: {
        sessionID: kiloSessionId,
        directory: `/cloud-agent/sessions/${kiloSessionId}`,
        sandbox: snapshot,
      },
    });
    expect(
      projectSystemFeedEvent('cloud.sandbox.status', { status: 'starting' }, kiloSessionId)
    ).toBeNull();
  });

  it('drops any event type outside the allowlist', () => {
    expect(projectSystemFeedEvent('kilocode', { type: 'message' }, kiloSessionId)).toBeNull();
    expect(projectSystemFeedEvent('output', 'hello', kiloSessionId)).toBeNull();
    expect(
      projectSystemFeedEvent('cloud.message.sent', { messageId: 'msg' }, kiloSessionId)
    ).toBeNull();
  });
});

function socketDouble() {
  const socket = Object.assign(new EventTarget(), { accept: vi.fn(), close: vi.fn() });
  const upgrade = Object.assign(new Response(null), { webSocket: socket });
  return {
    socket,
    upgrade,
    push: (payload: unknown) => {
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
    },
    end: () => socket.dispatchEvent(new Event('close')),
  };
}

type RootResolver = (params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
  tenant?: HostedTenant;
}) => Promise<{ cloudAgentSessionId: string } | null>;

function openFeed(
  reply: (url: URL) => Response | Promise<Response>,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
  onClose?: () => void,
  requests?: URL[],
  options?: {
    env?: Partial<Env>;
    tenant?: HostedTenant;
    resolveRootSession?: RootResolver | null;
  }
) {
  const env = {
    SANDBOX_SESSION: {
      idFromName: () => 'test',
      get: () => ({
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          requests?.push(url);
          return reply(url);
        },
      }),
    },
    ...options?.env,
  } as unknown as Env;
  const resolveRootSession =
    options?.resolveRootSession === null
      ? undefined
      : (options?.resolveRootSession ??
        (async () => ({ cloudAgentSessionId }) satisfies { cloudAgentSessionId: string }));
  return openSystemFeedStream({
    env,
    ctx,
    userId: 'user-1',
    cloudAgentSessionId,
    kiloSessionId,
    ...(options?.tenant === undefined ? {} : { tenant: options.tenant }),
    ...(resolveRootSession === undefined ? {} : { resolveRootSession }),
    onClose,
  });
}

async function readSseEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number
): Promise<unknown[]> {
  const decoder = new TextDecoder();
  const events: unknown[] = [];
  let buffer = '';
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let separator = buffer.indexOf('\n\n');
    while (separator !== -1) {
      const chunk = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const dataLine = chunk.split('\n').find(line => line.startsWith('data: '));
      if (dataLine !== undefined) events.push(JSON.parse(dataLine.slice('data: '.length)));
      separator = buffer.indexOf('\n\n');
    }
  }
  return events;
}

function streamReader(response: Response): ReadableStreamDefaultReader<Uint8Array> {
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  if (response.body === null) throw new Error('expected an SSE body');
  return response.body.getReader();
}

async function openStreams() {
  const upstream = socketDouble();
  const requests: URL[] = [];
  const reader = streamReader(
    await openFeed(() => upstream.upgrade, undefined, undefined, requests)
  );
  return { upstream, reader, requests };
}

describe('openSystemFeedStream', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens one upstream stream requesting preparation, cloud status, and sandbox status', async () => {
    const { reader, requests } = await openStreams();

    expect(requests).toHaveLength(1);
    const url = requests[0]!;
    expect(url.pathname).toBe('/stream');
    expect(url.searchParams.get('eventTypes')).toBe('preparing,cloud.status,cloud.sandbox.status');
    expect(url.searchParams.get('kiloSessionId')).toBe(kiloSessionId);
    expect(url.searchParams.has('sandboxStatus')).toBe(false);
    await reader.cancel();
  });

  it.each([
    [404, 'KILO_LIVE_RUNTIME_UNAVAILABLE', 'stopped'],
    [503, 'KILO_SESSION_READ_RETRYABLE', 'unavailable'],
    [200, 'KILO_SESSION_READ_RETRYABLE', 'unavailable'],
  ] as const)(
    'classifies HTTP %d from the upstream before opening SSE',
    async (status, error, upstream) => {
      const log = vi.spyOn(logger, 'withFields');
      const response = await openFeed(() => new Response(null, { status }));

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('content-type')).toContain('application/json');
      await expect(response.json()).resolves.toEqual({
        error,
        message: expect.stringContaining('system feed'),
      });
      expect(log).toHaveBeenCalledExactlyOnceWith({
        event: 'system_feed_start',
        outcome: error,
        upstream,
      });
    }
  );

  it('returns retryable JSON when the upstream upgrade times out', async () => {
    vi.useFakeTimers();
    const responsePromise = openFeed(() => Promise.withResolvers<Response>().promise);
    await vi.advanceTimersByTimeAsync(5_000);

    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
  });

  it('returns retryable JSON when opening the upstream throws', async () => {
    const log = vi.spyOn(logger, 'withFields');
    const upstream = socketDouble();
    upstream.socket.accept.mockImplementation(() => {
      throw new Error('WebSocket accept failed');
    });
    const response = await openFeed(() => upstream.upgrade);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'system_feed_start',
      outcome: 'KILO_SESSION_READ_RETRYABLE',
      upstream: 'rejected',
    });
  });

  it.each(['close', 'error'] as const)(
    'classifies an upstream %s during startup',
    async notification => {
      const log = vi.spyOn(logger, 'withFields');
      const upstream = socketDouble();
      upstream.socket.accept.mockImplementation(() => {
        upstream.socket.dispatchEvent(new Event(notification));
      });
      const response = await openFeed(() => upstream.upgrade);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('content-type')).toContain('application/json');
      await expect(response.json()).resolves.toMatchObject({
        error: 'KILO_SESSION_READ_RETRYABLE',
      });
      expect(upstream.socket.close).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledExactlyOnceWith({
        event: 'system_feed_start',
        outcome: 'KILO_SESSION_READ_RETRYABLE',
        upstream: 'ended',
      });
    }
  );

  it('returns retryable JSON and closes the socket when startup replay exceeds its bound', async () => {
    const log = vi.spyOn(logger, 'withFields');
    const upstream = socketDouble();
    upstream.socket.accept.mockImplementation(() => {
      for (let index = 0; index < 1_100; index += 1) {
        upstream.push({ streamEventType: 'preparing', data: { step: 'cloning' } });
      }
    });
    const response = await openFeed(() => upstream.upgrade);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'system_feed_start',
      outcome: 'KILO_SESSION_READ_RETRYABLE',
      upstream: 'replay_buffer_full',
    });
    expect(upstream.socket.close).toHaveBeenCalledOnce();
  });

  it('replays and then tails preparation, cloud status, and sandbox status on one stream', async () => {
    const { reader, upstream } = await openStreams();
    const sleeping = { ...startingSnapshot(), status: 'sleeping', detailCode: 'sandbox_stopped' };
    upstream.push({
      streamEventType: 'preparing',
      data: { step: 'cloning', message: 'replayed' },
    });
    upstream.push({
      streamEventType: 'cloud.status',
      data: { cloudStatus: { type: 'ready' } },
    });
    upstream.push({ streamEventType: 'cloud.sandbox.status', data: startingSnapshot() });

    const replayed = await readSseEvents(reader, 3);
    expect(replayed).toEqual([
      expect.objectContaining({
        type: 'preparing',
        properties: expect.objectContaining({ sessionID: kiloSessionId }),
      }),
      expect.objectContaining({
        type: 'cloud.status',
        properties: expect.objectContaining({ cloudStatus: { type: 'ready' } }),
      }),
      expect.objectContaining({
        type: 'cloud.sandbox.status',
        properties: expect.objectContaining({ sandbox: startingSnapshot() }),
      }),
    ]);

    upstream.push({
      streamEventType: 'preparing',
      data: { step: 'ready', message: 'live' },
    });
    upstream.push({ streamEventType: 'cloud.sandbox.status', data: sleeping });
    const live = await readSseEvents(reader, 2);
    expect(live).toEqual([
      expect.objectContaining({
        type: 'preparing',
        properties: expect.objectContaining({ preparation: { step: 'ready', message: 'live' } }),
      }),
      expect.objectContaining({
        type: 'cloud.sandbox.status',
        properties: expect.objectContaining({ sandbox: sleeping }),
      }),
    ]);
    await reader.cancel();
  });

  it('drops non-allowlisted upstream frames and keeps only the allowlisted ones', async () => {
    const { reader, upstream } = await openStreams();
    upstream.push({ streamEventType: 'kilocode', data: { secret: 'x' } });
    upstream.push({ streamEventType: 'preparing', data: { step: 'branch' } });

    const events = await readSseEvents(reader, 1);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'preparing',
        properties: expect.objectContaining({ preparation: { step: 'branch' } }),
      }),
    ]);
    await reader.cancel();
  });

  it('closes the upstream when the subscriber cancels', async () => {
    const { reader, upstream } = await openStreams();
    await reader.cancel();
    expect(upstream.socket.close).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'upstream end'] as const)('reports its end once after a %s', async cause => {
    const upstream = socketDouble();
    const onClose = vi.fn();
    const response = await openFeed(() => upstream.upgrade, undefined, onClose);
    expect(onClose).not.toHaveBeenCalled();
    if (cause === 'cancel') await response.body?.cancel();
    upstream.end();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('sends heartbeats on an open feed and stops them on cancellation', async () => {
    vi.useFakeTimers();
    const { reader } = await openStreams();

    await vi.advanceTimersByTimeAsync(10_000);
    const heartbeat = await reader.read();
    expect(new TextDecoder().decode(heartbeat.value)).toBe(': heartbeat\n\n');
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes the upstream and errors the subscriber on backpressure', async () => {
    const { reader, upstream } = await openStreams();
    for (let index = 0; index < 200; index += 1) {
      upstream.push({ streamEventType: 'preparing', data: { step: 'cloning' } });
    }
    await expect(reader.read()).rejects.toThrow('fell behind');
    expect(upstream.socket.close).toHaveBeenCalledOnce();
  });

  it('closes the stream when the upstream ends', async () => {
    const { reader, upstream } = await openStreams();
    upstream.end();
    expect((await reader.read()).done).toBe(true);
    expect(upstream.socket.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['missing', null],
    [
      'mismatched',
      { cloudAgentSessionId: `workspace_${'f'.repeat(8)}-0000-0000-0000-000000000000` },
    ],
  ] as const)(
    'refuses a %s root mapping before opening the upstream socket',
    async (_case, root) => {
      const upstream = socketDouble();
      const requests: URL[] = [];
      const response = await openFeed(() => upstream.upgrade, undefined, undefined, requests, {
        resolveRootSession: async () => root,
      });

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_NOT_FOUND' });
      expect(requests).toHaveLength(0);
      expect(upstream.socket.accept).not.toHaveBeenCalled();
    }
  );

  it('retries transient initial resolution failures and fails closed after three attempts', async () => {
    const resolveRootSession = vi.fn(async () => {
      throw new Error('session ingest unavailable');
    });
    const upstream = socketDouble();
    const requests: URL[] = [];
    const response = await openFeed(() => upstream.upgrade, undefined, undefined, requests, {
      resolveRootSession,
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(resolveRootSession).toHaveBeenCalledTimes(3);
    expect(requests).toHaveLength(0);
  });

  it('fails closed when initial identity resolution times out', async () => {
    vi.useFakeTimers();
    const resolveRootSession = vi.fn(
      () => Promise.withResolvers<{ cloudAgentSessionId: string } | null>().promise
    );
    const upstream = socketDouble();
    const requests: URL[] = [];
    const responsePromise = openFeed(() => upstream.upgrade, undefined, undefined, requests, {
      resolveRootSession,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const response = await responsePromise;

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(resolveRootSession).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
  });

  it('resolves the default root mapping through the tenant-bound SESSION_INGEST method', async () => {
    const resolveTenant = vi.fn(async () => ({ cloudAgentSessionId }));
    const resolveGlobal = vi.fn(async () => ({ cloudAgentSessionId }));
    const env = {
      SESSION_INGEST: {
        resolveTenantCloudAgentRootSession: resolveTenant,
        resolveCloudAgentRootSessionForKiloSession: resolveGlobal,
      },
    } as unknown as Partial<Env>;
    const upstream = socketDouble();
    const response = await openFeed(() => upstream.upgrade, undefined, undefined, undefined, {
      env,
      tenant: { organizationId: 'organization-1' },
      resolveRootSession: null,
    });

    expect(response.status).toBe(200);
    expect(resolveTenant).toHaveBeenCalledWith('organization-1', {
      kiloUserId: 'user-1',
      kiloSessionId,
    });
    expect(resolveGlobal).not.toHaveBeenCalled();
    await response.body?.cancel();
  });

  it('returns not found when SESSION_INGEST is unavailable to default resolution', async () => {
    const upstream = socketDouble();
    const requests: URL[] = [];
    const response = await openFeed(() => upstream.upgrade, undefined, undefined, requests, {
      resolveRootSession: null,
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_NOT_FOUND' });
    expect(requests).toHaveLength(0);
  });

  it('revalidates before the first emission when opening the upstream outlasts the identity window', async () => {
    vi.useFakeTimers();
    const resolveRootSession = vi
      .fn<RootResolver>()
      .mockResolvedValueOnce({ cloudAgentSessionId })
      .mockResolvedValueOnce(null);
    const upstream = socketDouble();
    const onClose = vi.fn();
    const opened = Promise.withResolvers<Response>();
    const responsePromise = openFeed(() => opened.promise, undefined, onClose, undefined, {
      resolveRootSession,
    });
    await vi.advanceTimersByTimeAsync(1_500);
    opened.resolve(upstream.upgrade);
    const reader = streamReader(await responsePromise);
    upstream.push({ streamEventType: 'preparing', data: { step: 'ready' } });

    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(resolveRootSession).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledOnce();
    expect(upstream.socket.close).toHaveBeenCalledOnce();
  });

  it('buffers live frames during revalidation and drops them without emitting when access is revoked', async () => {
    vi.useFakeTimers();
    let deny!: (root: { cloudAgentSessionId: string } | null) => void;
    const resolveRootSession = vi
      .fn<RootResolver>()
      .mockResolvedValueOnce({ cloudAgentSessionId })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            deny = resolve;
          })
      );
    const upstream = socketDouble();
    const onClose = vi.fn();
    const reader = streamReader(
      await openFeed(() => upstream.upgrade, undefined, onClose, undefined, { resolveRootSession })
    );
    await vi.advanceTimersByTimeAsync(1_000);
    upstream.push({ streamEventType: 'preparing', data: { step: 'ready' } });
    await vi.advanceTimersByTimeAsync(0);

    expect(resolveRootSession).toHaveBeenCalledTimes(2);
    const pendingRead = reader.read();
    let settled = false;
    void pendingRead.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    deny(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pendingRead).toEqual({ done: true, value: undefined });
    expect(onClose).toHaveBeenCalledOnce();
    expect(upstream.socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes without emitting buffered frames when post-open revalidation exhausts retries', async () => {
    vi.useFakeTimers();
    const resolveRootSession = vi
      .fn<RootResolver>()
      .mockResolvedValueOnce({ cloudAgentSessionId })
      .mockRejectedValue(new Error('session ingest unavailable'));
    const upstream = socketDouble();
    const onClose = vi.fn();
    const reader = streamReader(
      await openFeed(() => upstream.upgrade, undefined, onClose, undefined, { resolveRootSession })
    );
    await vi.advanceTimersByTimeAsync(1_000);
    upstream.push({ streamEventType: 'preparing', data: { step: 'ready' } });
    await vi.advanceTimersByTimeAsync(1);

    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(resolveRootSession).toHaveBeenCalledTimes(4);
    expect(onClose).toHaveBeenCalledOnce();
    expect(upstream.socket.close).toHaveBeenCalledOnce();
  });

  it('revalidates before an idle heartbeat and closes the stream on denial', async () => {
    vi.useFakeTimers();
    const resolveRootSession = vi
      .fn<RootResolver>()
      .mockResolvedValueOnce({ cloudAgentSessionId })
      .mockResolvedValueOnce(null);
    const upstream = socketDouble();
    const onClose = vi.fn();
    const reader = streamReader(
      await openFeed(() => upstream.upgrade, undefined, onClose, undefined, { resolveRootSession })
    );
    const pendingRead = reader.read();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await pendingRead).toEqual({ done: true, value: undefined });
    expect(resolveRootSession).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledOnce();
    expect(upstream.socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reuses one in-flight revalidation across frames and emits them in FIFO order', async () => {
    vi.useFakeTimers();
    let approve!: (root: { cloudAgentSessionId: string } | null) => void;
    const resolveRootSession = vi
      .fn<RootResolver>()
      .mockResolvedValueOnce({ cloudAgentSessionId })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            approve = resolve;
          })
      );
    const upstream = socketDouble();
    const reader = streamReader(
      await openFeed(() => upstream.upgrade, undefined, undefined, undefined, {
        resolveRootSession,
      })
    );
    await vi.advanceTimersByTimeAsync(1_000);
    upstream.push({ streamEventType: 'preparing', data: { step: 'one' } });
    upstream.push({ streamEventType: 'preparing', data: { step: 'two' } });
    upstream.push({ streamEventType: 'preparing', data: { step: 'three' } });
    await vi.advanceTimersByTimeAsync(0);

    expect(resolveRootSession).toHaveBeenCalledTimes(2);
    approve({ cloudAgentSessionId });
    await vi.advanceTimersByTimeAsync(0);
    const events = await readSseEvents(reader, 3);
    expect(
      events.map(
        event =>
          (event as { properties: { preparation: { step: string } } }).properties.preparation.step
      )
    ).toEqual(['one', 'two', 'three']);

    upstream.push({ streamEventType: 'preparing', data: { step: 'four' } });
    const [next] = await readSseEvents(reader, 1);
    expect(
      (next as { properties: { preparation: { step: string } } }).properties.preparation.step
    ).toBe('four');
    expect(resolveRootSession).toHaveBeenCalledTimes(2);
    await reader.cancel();
  });
});
