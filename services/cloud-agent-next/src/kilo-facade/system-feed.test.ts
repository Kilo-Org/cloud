import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { SandboxStatusSnapshot } from '../shared/sandbox-status.js';
import { logger } from '../logger.js';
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

type FeedChannel = 'events' | 'sandbox';

function openFeed(
  reply: (channel: FeedChannel) => Response | Promise<Response>,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
  onClose?: () => void
) {
  const env = {
    SANDBOX_SESSION: {
      idFromName: () => 'test',
      get: () => ({
        fetch: async (request: Request) => {
          const channel = new URL(request.url).searchParams.has('sandboxStatus')
            ? 'sandbox'
            : 'events';
          return reply(channel);
        },
      }),
    },
  } as unknown as Env;
  return openSystemFeedStream({
    env,
    ctx,
    userId: 'user-1',
    cloudAgentSessionId,
    kiloSessionId,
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
  const events = socketDouble();
  const sandbox = socketDouble();
  const reader = streamReader(
    await openFeed(channel => (channel === 'events' ? events : sandbox).upgrade)
  );
  events.push({ streamEventType: 'bootstrap.complete', data: {} });
  return { events, sandbox, reader };
}

describe('openSystemFeedStream', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [404, 101, 'KILO_LIVE_RUNTIME_UNAVAILABLE', 'events', 'stopped'],
    [404, 503, 'KILO_LIVE_RUNTIME_UNAVAILABLE', 'events', 'stopped'],
    [101, 404, 'KILO_SESSION_READ_RETRYABLE', 'sandbox', 'stopped'],
    [101, 503, 'KILO_SESSION_READ_RETRYABLE', 'sandbox', 'unavailable'],
    [200, 101, 'KILO_SESSION_READ_RETRYABLE', 'events', 'unavailable'],
  ] as const)(
    'classifies HTTP %d from events and %d from sandbox before opening SSE',
    async (eventsStatus, sandboxStatus, error, channel, upstream) => {
      const log = vi.spyOn(logger, 'withFields');
      const sibling = socketDouble();
      const response = await openFeed(source => {
        const status = source === 'events' ? eventsStatus : sandboxStatus;
        return status === 101 ? sibling.upgrade : new Response(null, { status });
      });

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
        channel,
        upstream,
      });
      if (eventsStatus === 101 || sandboxStatus === 101) {
        expect(sibling.socket.close).toHaveBeenCalledExactlyOnceWith(1000, 'Session stream closed');
      }
    }
  );

  it('returns the events stop before sandbox settles and closes the late sandbox socket', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(logger, 'withFields');
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    const sandbox = socketDouble();
    const sandboxOpening = Promise.withResolvers<Response>();
    const reply = vi.fn((channel: FeedChannel) =>
      channel === 'events' ? new Response(null, { status: 404 }) : sandboxOpening.promise
    );
    const settled = vi.fn<(response: Response) => void>();
    const opening = openFeed(reply, { waitUntil });
    void opening.then(settled);

    await vi.advanceTimersByTimeAsync(0);
    expect(reply).toHaveBeenCalledWith('sandbox');
    expect(settled).toHaveBeenCalledOnce();
    const response = await opening;
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(response.headers.get('content-type')).toBe('application/json');
    await expect(response.json()).resolves.toMatchObject({
      error: 'KILO_LIVE_RUNTIME_UNAVAILABLE',
    });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'system_feed_start',
      outcome: 'KILO_LIVE_RUNTIME_UNAVAILABLE',
      channel: 'events',
      upstream: 'stopped',
    });
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(sandbox.socket.close).not.toHaveBeenCalled();

    sandboxOpening.resolve(sandbox.upgrade);
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));
    expect(sandbox.socket.close).toHaveBeenCalledExactlyOnceWith(1000, 'Session stream closed');
    expect(log).toHaveBeenCalledOnce();
  });

  it('returns retryable JSON and closes the open sibling when an upgrade times out', async () => {
    vi.useFakeTimers();
    const events = socketDouble();
    const sandbox = socketDouble();
    const sandboxOpening = Promise.withResolvers<Response>();
    const opening = openFeed(channel =>
      channel === 'events' ? events.upgrade : sandboxOpening.promise
    );
    await vi.advanceTimersByTimeAsync(5_000);

    const response = await opening;
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(events.socket.close).toHaveBeenCalledOnce();

    sandboxOpening.resolve(sandbox.upgrade);
    await vi.advanceTimersByTimeAsync(0);
    expect(sandbox.socket.close).toHaveBeenCalledOnce();
  });

  it('closes the open sibling when the other socket opener throws', async () => {
    const events = socketDouble();
    const sandbox = socketDouble();
    sandbox.socket.accept.mockImplementation(() => {
      throw new Error('WebSocket accept failed');
    });
    const response = await openFeed(channel => (channel === 'events' ? events : sandbox).upgrade);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(events.socket.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['events', 'close', 101],
    ['events', 'error', 101],
    ['sandbox', 'close', 101],
    ['sandbox', 'error', 101],
    ['sandbox', 'close', 404],
  ] as const)(
    'classifies a startup %s socket %s while the sibling upgrade to HTTP %d is pending',
    async (channel, notification, siblingStatus) => {
      const log = vi.spyOn(logger, 'withFields');
      const first = socketDouble();
      const sibling = socketDouble();
      const accepted = Promise.withResolvers<void>();
      const siblingOpening = Promise.withResolvers<Response>();
      first.socket.accept.mockImplementation(accepted.resolve);
      const opening = openFeed(source =>
        source === channel ? first.upgrade : siblingOpening.promise
      );

      await accepted.promise;
      first.socket.dispatchEvent(new Event(notification));
      siblingOpening.resolve(
        siblingStatus === 101 ? sibling.upgrade : new Response(null, { status: siblingStatus })
      );
      const response = await opening;

      const error =
        siblingStatus === 404 ? 'KILO_LIVE_RUNTIME_UNAVAILABLE' : 'KILO_SESSION_READ_RETRYABLE';
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('content-type')).toBe('application/json');
      await expect(response.json()).resolves.toMatchObject({ error });
      expect(first.socket.close).toHaveBeenCalledOnce();
      expect(sibling.socket.close).toHaveBeenCalledTimes(siblingStatus === 101 ? 1 : 0);
      expect(log).toHaveBeenCalledExactlyOnceWith({
        event: 'system_feed_start',
        outcome: error,
        channel: siblingStatus === 404 ? 'events' : channel,
        upstream: siblingStatus === 404 ? 'stopped' : 'ended',
      });
    }
  );

  it('returns retryable JSON and closes both sockets when startup replay exceeds its bound', async () => {
    const log = vi.spyOn(logger, 'withFields');
    const events = socketDouble();
    const sandbox = socketDouble();
    events.socket.accept.mockImplementation(() => {
      for (let index = 0; index < 1_100; index += 1) {
        events.push({ streamEventType: 'preparing', data: { step: 'cloning' } });
      }
    });
    const response = await openFeed(channel => (channel === 'events' ? events : sandbox).upgrade);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: 'KILO_SESSION_READ_RETRYABLE' });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'system_feed_start',
      outcome: 'KILO_SESSION_READ_RETRYABLE',
      channel: 'events',
      upstream: 'replay_buffer_full',
    });
    expect(events.socket.close).toHaveBeenCalledOnce();
    expect(sandbox.socket.close).toHaveBeenCalledOnce();
  });

  it('replays and then tails preparation and cloud events from the event channel', async () => {
    const eventsSocket = socketDouble();
    const sandbox = socketDouble();
    const sandboxOpening = Promise.withResolvers<Response>();
    const replayed = Promise.withResolvers<void>();
    const opening = openFeed(channel =>
      channel === 'events' ? eventsSocket.upgrade : sandboxOpening.promise
    );
    eventsSocket.socket.accept.mockImplementation(() => {
      eventsSocket.push({
        streamEventType: 'preparing',
        data: { step: 'cloning', message: 'replayed' },
      });
      eventsSocket.push({
        streamEventType: 'cloud.status',
        data: { cloudStatus: { type: 'ready' } },
      });
      replayed.resolve();
    });
    await replayed.promise;
    sandboxOpening.resolve(sandbox.upgrade);
    const reader = streamReader(await opening);
    const events = await readSseEvents(reader, 2);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'preparing',
        properties: expect.objectContaining({ sessionID: kiloSessionId }),
      }),
      expect.objectContaining({
        type: 'cloud.status',
        properties: expect.objectContaining({ cloudStatus: { type: 'ready' } }),
      }),
    ]);

    eventsSocket.push({
      streamEventType: 'preparing',
      data: { step: 'ready', message: 'live' },
    });
    const live = await readSseEvents(reader, 1);
    expect(live).toEqual([
      expect.objectContaining({
        type: 'preparing',
        properties: expect.objectContaining({ preparation: { step: 'ready', message: 'live' } }),
      }),
    ]);
    await reader.cancel();
  });

  it('holds sandbox status frames until the event channel replay bootstrap completes', async () => {
    const events = socketDouble();
    const sandbox = socketDouble();
    const reader = streamReader(
      await openFeed(channel => (channel === 'events' ? events : sandbox).upgrade)
    );
    // The sandbox channel can answer before the event channel finishes its replay.
    sandbox.push({ streamEventType: 'cloud.sandbox.status', data: startingSnapshot() });
    events.push({
      streamEventType: 'preparing',
      data: { step: 'cloning', message: 'replayed' },
    });
    events.push({ streamEventType: 'cloud.status', data: { cloudStatus: { type: 'ready' } } });
    events.push({ streamEventType: 'bootstrap.complete', data: {} });

    const received = await readSseEvents(reader, 3);
    expect(received.map(event => (event as { type: string }).type)).toEqual([
      'preparing',
      'cloud.status',
      'cloud.sandbox.status',
    ]);
    await reader.cancel();
  });

  it('drains held sandbox frames on pull when the stream queue is full', async () => {
    const events = socketDouble();
    const sandbox = socketDouble();
    const reader = streamReader(
      await openFeed(channel => (channel === 'events' ? events : sandbox).upgrade)
    );
    sandbox.push({ streamEventType: 'cloud.sandbox.status', data: startingSnapshot() });
    for (let index = 0; index < 64; index += 1) {
      events.push({ streamEventType: 'preparing', data: { step: 'cloning' } });
    }
    events.push({ streamEventType: 'bootstrap.complete', data: {} });

    const received = await readSseEvents(reader, 65);
    expect(received).toHaveLength(65);
    expect(received.at(-1)).toEqual(expect.objectContaining({ type: 'cloud.sandbox.status' }));
    await reader.cancel();
  });

  it('bounds held sandbox frames together with pending event replay frames', async () => {
    const events = socketDouble();
    const sandbox = socketDouble();
    const sandboxOpening = Promise.withResolvers<Response>();
    const sandboxRequested = Promise.withResolvers<void>();
    events.socket.accept.mockImplementation(() => {
      for (let index = 0; index < 100; index += 1) {
        events.push({ streamEventType: 'preparing', data: { step: 'cloning' } });
      }
    });
    const opening = openFeed(channel => {
      if (channel === 'events') return events.upgrade;
      sandboxRequested.resolve();
      return sandboxOpening.promise;
    });

    await sandboxRequested.promise;
    sandboxOpening.resolve(sandbox.upgrade);
    const reader = streamReader(await opening);
    // 64 replay frames fill the stream queue and 36 stay buffered, leaving 988
    // places under MAX_PENDING_REPLAY_FRAMES for held sandbox frames.
    sandbox.push({ streamEventType: 'cloud.sandbox.status', data: startingSnapshot() });
    for (let index = 1; index < 989; index += 1) {
      sandbox.push({ streamEventType: 'cloud.sandbox.status', data: startingSnapshot() });
    }
    await expect(reader.read()).rejects.toThrow('fell behind');
    expect(events.socket.close).toHaveBeenCalledOnce();
    expect(sandbox.socket.close).toHaveBeenCalledOnce();
  });

  it('streams the sandbox status snapshot and live updates from the sandbox channel', async () => {
    const { reader, sandbox } = await openStreams();
    sandbox.push({ streamEventType: 'cloud.sandbox.status', data: startingSnapshot() });
    const sleeping = { ...startingSnapshot(), status: 'sleeping', detailCode: 'sandbox_stopped' };
    sandbox.push({ streamEventType: 'cloud.sandbox.status', data: sleeping });

    const events = await readSseEvents(reader, 2);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'cloud.sandbox.status',
        properties: expect.objectContaining({ sandbox: startingSnapshot() }),
      }),
      expect.objectContaining({
        type: 'cloud.sandbox.status',
        properties: expect.objectContaining({ sandbox: sleeping }),
      }),
    ]);
    await reader.cancel();
  });

  it('drops non-allowlisted upstream frames and keeps only the allowlisted ones', async () => {
    const { reader, events: eventsSocket } = await openStreams();
    eventsSocket.push({ streamEventType: 'kilocode', data: { secret: 'x' } });
    eventsSocket.push({ streamEventType: 'preparing', data: { step: 'branch' } });

    const events = await readSseEvents(reader, 1);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'preparing',
        properties: expect.objectContaining({ preparation: { step: 'branch' } }),
      }),
    ]);
    await reader.cancel();
  });

  it('closes both upstreams when the subscriber cancels', async () => {
    const { reader, events, sandbox } = await openStreams();
    await reader.cancel();
    expect(events.socket.close).toHaveBeenCalledOnce();
    expect(sandbox.socket.close).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'upstream end'])('reports its end once after a %s', async cause => {
    const events = socketDouble();
    const sandbox = socketDouble();
    const onClose = vi.fn();
    const response = await openFeed(
      channel => (channel === 'events' ? events : sandbox).upgrade,
      undefined,
      onClose
    );
    expect(onClose).not.toHaveBeenCalled();
    if (cause === 'cancel') await response.body?.cancel();
    events.end();
    sandbox.end();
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

  it('closes the upstreams and errors the subscriber on backpressure', async () => {
    const { reader, events, sandbox } = await openStreams();
    for (let index = 0; index < 200; index += 1) {
      events.push({ streamEventType: 'preparing', data: { step: 'cloning' } });
    }
    await expect(reader.read()).rejects.toThrow('fell behind');
    expect(events.socket.close).toHaveBeenCalledOnce();
    expect(sandbox.socket.close).toHaveBeenCalledOnce();
  });

  it.each(['events', 'sandbox'] as const)(
    'closes the stream when the %s channel ends',
    async channel => {
      const stream = await openStreams();
      const { reader, events, sandbox } = stream;
      stream[channel].end();
      expect((await reader.read()).done).toBe(true);
      expect(events.socket.close).toHaveBeenCalledOnce();
      expect(sandbox.socket.close).toHaveBeenCalledOnce();
    }
  );
});
