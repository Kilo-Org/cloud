import { rejects } from 'node:assert/strict';
import { expect, it } from 'bun:test';
import {
  createKilo2EventFeed,
  nativeTurnError,
  readKilo2Sse,
  selectStaleHistoryTickets,
} from './kilo2-event-feed.js';
import { classifyAssistantFailure } from '../../../src/shared/assistant-failure.js';
import { kilo2ConversationMessageSchema } from '../../../src/shared/kilo2-conversation.js';
import { classifyCloudAgentFailure } from '@kilocode/worker-utils/cloud-agent-failure';
import type { KiloFeedEvent } from './kilo-event-feed.js';
import type { HarnessActivityEvent } from './harness-activity.js';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';

it('persists a native background notice before another model turn starts', async () => {
  const events: KiloFeedEvent[] = [];
  const received = Promise.withResolvers<void>();
  const message = {
    id: 'msg_notice',
    type: 'synthetic',
    time: { created: 3 },
    description: 'Run tests',
    metadata: { source: 'shell', shellID: 'sh_test', state: 'completed', exit: 7 },
    text: '<shell id="sh_test" state="completed" command="pnpm test">\nTests failed\n</shell>',
  };
  const native = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/api/event')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_notice', type: 'session.synthetic', created: 3, data: { sessionID: 'ses_root', text: message.text, description: message.description, metadata: message.metadata }, location: { directory: '/workspace' } })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (path === '/api/session/ses_root/message/msg_notice')
        return Response.json({ data: message });
      return Response.json({
        data: {
          id: 'ses_root',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 3 },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: {
      server: { url: native.url.origin },
      directory: '/workspace',
      nativeRuntimeId: 'rt_local',
    },
    signal: AbortSignal.timeout(5000),
    onEvent(event) {
      events.push(event);
      if (event.type === 'conversation.message.updated') received.resolve();
    },
    onFailure() {},
  });
  try {
    await feed.open();
    await received.promise;
    expect(
      events.find(event => event.type === 'conversation.message.updated')?.properties
    ).toMatchObject({ sessionID: 'ses_root', message });
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('translates native drain proof without session reads or conversation history', async () => {
  const events: KiloFeedEvent[] = [];
  let reads = 0;
  const marker = { sessionID: 'ses_root', token: 'proof-token' };
  const native = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== '/api/event') {
        reads++;
        return new Response(null, { status: 503 });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const [type, data] of [
              ['server.connected', {}],
              ['rpc.kilocode.session-drain.drained', marker],
            ] as const)
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 1, location: { directory: '/workspace' } })}\n\n`
                )
              );
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      );
    },
  });
  const received = Promise.withResolvers<void>();
  const feed = createKilo2EventFeed({
    source: {
      server: { url: native.url.origin },
      directory: '/workspace',
      nativeRuntimeId: 'rt_v2',
    },
    signal: AbortSignal.timeout(5000),
    onEvent(event) {
      events.push(event);
      if (event.type === 'session.drained') received.resolve();
    },
    onFailure() {},
  });
  try {
    await feed.open();
    await received.promise;
    expect(events).toEqual([
      { type: 'server.connected', properties: {}, directory: undefined, nativeRuntimeId: 'rt_v2' },
      {
        type: 'session.drained',
        properties: marker,
        directory: '/workspace',
        nativeRuntimeId: 'rt_v2',
      },
    ]);
    expect(reads).toBe(0);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('does not acknowledge a later prompt from an earlier interrupted execution snapshot', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_local';
  const events: KiloFeedEvent[] = [];
  const activity: HarnessActivityEvent[] = [];
  const messages = () =>
    activity.flatMap(event => (event.activity.type === 'message' ? [event.activity.message] : []));
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>, created = 10) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname.endsWith('/message'))
        return Response.json({
          data: [
            { id: 'msg_next', type: 'user', text: 'next prompt', time: { created: 20 } },
            { id: 'msg_old', type: 'user', text: 'old prompt', time: { created: 1 } },
          ],
          cursor: { next: null },
        });
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onHarnessActivity: event => activity.push(event),
    onFailure() {
      throw new Error('Native feed failed');
    },
  });
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Native event did not arrive');
      await Bun.sleep(5);
    }
  }
  try {
    await feed.open();
    controller?.enqueue(frame('command.updated', {}));
    await until(() => events.some(event => event.type === 'command.updated'));
    expect(events.find(event => event.type === 'command.updated')).toEqual({
      type: 'command.updated',
      properties: {},
      directory,
      nativeRuntimeId: 'runtime_local',
    });
    controller?.enqueue(frame('session.execution.interrupted', { sessionID }));
    await until(() => events.some(event => event.type === 'session.turn.close'));
    expect(messages()).toEqual([]);
    const idle = events.findIndex(event => event.type === 'session.status');
    const close = events.findIndex(event => event.type === 'session.turn.close');
    expect(idle).toBeLessThan(close);
    controller?.enqueue(frame('session.execution.started', { sessionID }, 21));
    controller?.enqueue(frame('session.inbox.delivered', { sessionID, inboxID: 'msg_next' }, 22));
    await until(() => messages().length > 0);
    expect(messages()).toEqual([
      { sessionId: sessionID, id: 'msg_next', role: 'user', time: { created: 20 } },
    ]);
    expect(events.some(event => event.type.startsWith('message.'))).toBe(false);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it.each([
  [undefined, undefined],
  [{ type: 'provider.internal', message: 'internal' }, 'provider_unavailable'],
  [{ type: 'provider.internal', message: 'internal', name: null }, 'provider_unavailable'],
  [{ type: 'provider.internal', message: 'internal', name: 42 }, 'provider_unavailable'],
  [{ type: 'provider.internal', message: 'internal', name: false }, 'provider_unavailable'],
  [{ type: 'provider.internal', message: 'internal', name: {} }, 'provider_unavailable'],
  [{ type: 'provider.internal', message: 'internal', name: [] }, 'provider_unavailable'],
  [{ type: 'tool.execution', message: 'failed' }, 'unknown'],
  [{ type: 'unknown', message: 'failed', name: 'ContextOverflowError' }, 'context_limit'],
] as const)('preserves native error %j when a read fails', async (error, reason) => {
  const directory = '/workspace';
  const sessionID = 'ses_local';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  let failures = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname.endsWith('/message')) return new Response('unavailable', { status: 500 });
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onFailure: () => (failures += 1),
    log: message => logs.push(message),
  });
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Native event did not arrive');
      await Bun.sleep(5);
    }
  }
  try {
    await feed.open();
    const terminalType =
      error === undefined ? 'session.execution.succeeded' : 'session.execution.failed';
    controller?.enqueue(frame(terminalType, { sessionID, error }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => events.some(event => event.type === 'session.updated'));
    expect(events.map(event => event.type)).toContain('session.turn.close');
    expect(
      events.find(event => event.type === 'conversation.event')?.properties.event
    ).toMatchObject({
      type: terminalType,
      data: error === undefined ? {} : { error },
    });
    const turnClose = events.find(event => event.type === 'session.turn.close')?.properties;
    expect(turnClose).toMatchObject({
      sessionID,
      reason: error === undefined ? 'completed' : 'error',
    });
    if (reason === undefined) expect(turnClose).not.toHaveProperty('error');
    else expect(classifyAssistantFailure(turnClose?.error).reason).toBe(reason);
    expect(
      events
        .filter(event =>
          ['session.status', 'session.turn.close', 'session.idle'].includes(event.type)
        )
        .map(event => event.type)
    ).toEqual(['session.status', 'session.turn.close', 'session.idle']);
    expect(logs.some(message => message.includes('phase=frame_failed'))).toBe(true);
    expect(failures).toBe(0);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it.each([200, 503])(
  'clears retry status when the next native step starts with reads returning %s',
  async status => {
    const directory = '/workspace';
    const sessionID = 'ses_local';
    const events: KiloFeedEvent[] = [];
    let streamingStatus: KiloFeedEvent['properties'] | undefined;
    const finished = Promise.withResolvers<void>();
    const retry = {
      sessionID,
      assistantMessageID: 'msg_answer',
      attempt: 1,
      at: 20,
      error: { type: 'provider.internal', message: 'Provider request failed with HTTP 520' },
    };
    const native = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/api/event')
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const [type, data] of [
                  ['server.connected', {}],
                  ['session.execution.started', { sessionID }],
                  ['session.retry.scheduled', retry],
                  ['session.step.started', { sessionID, assistantMessageID: 'msg_answer' }],
                  [
                    'session.text.delta',
                    { sessionID, assistantMessageID: 'msg_answer', ordinal: 0, delta: 'Recovered' },
                  ],
                  ['session.retry.scheduled', { ...retry, attempt: 2, at: 30 }],
                  ['session.step.started', { sessionID, assistantMessageID: 'msg_answer' }],
                  ['session.execution.succeeded', { sessionID }],
                ] as const)
                  controller.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
                    )
                  );
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          );
        if (status !== 200) return new Response(null, { status });
        if (pathname.endsWith('/message'))
          return Response.json({ data: [], cursor: { next: null } });
        return Response.json({
          data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
        });
      },
    });
    const signal = AbortSignal.timeout(5000);
    const feed = createKilo2EventFeed({
      source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
      signal,
      onEvent(event) {
        events.push(event);
        if (event.type === 'session.idle') finished.resolve();
      },
      onHarnessActivity(event) {
        if (event.activity.type === 'delta')
          streamingStatus = events
            .filter(event => event.type === 'session.status')
            .at(-1)?.properties;
      },
      onFailure: () => finished.reject(new Error('Native feed failed')),
      log() {},
    });
    try {
      await feed.open();
      await finished.promise;
      expect(
        events.filter(event => event.type === 'session.status').map(event => event.properties)
      ).toEqual([
        { sessionID, status: { type: 'busy' } },
        {
          sessionID,
          status: { type: 'retry', attempt: 1, next: 20, message: retry.error.message },
        },
        { sessionID, status: { type: 'busy' } },
        {
          sessionID,
          status: { type: 'retry', attempt: 2, next: 30, message: retry.error.message },
        },
        { sessionID, status: { type: 'busy' } },
        { sessionID, status: { type: 'idle' } },
      ]);
      expect(streamingStatus).toEqual({ sessionID, status: { type: 'busy' } });
      expect(events.filter(event => event.type === 'session.turn.open')).toHaveLength(1);
      expect(events.filter(event => event.type === 'session.turn.close')).toHaveLength(1);
    } finally {
      feed.close();
      await native.stop(true);
    }
  }
);

it.each(['cached', 'http_error', 'history_exhausted'])(
  'projects the final answer after the prompt leaves the window (%s)',
  async scenario => {
    const directory = '/workspace';
    const sessionID = 'ses_child';
    const prompt = { id: 'msg_prompt', type: 'user', text: 'Run the steps', time: { created: 1 } };
    const previousPrompt = { ...prompt, id: 'msg_previous', time: { created: 0 } };
    const steps = Array.from({ length: KILO_ACTIVITY_MESSAGE_LIMIT * 2 }, (_, index) => ({
      id: `msg_step_${index}`,
      type: 'assistant',
      time: { created: index + 2 },
      content: [{ type: 'text', text: `Step ${index + 1}` }],
    }));
    const answer = {
      id: 'msg_answer',
      type: 'assistant',
      time: { created: steps.length + 2, completed: steps.length + 3 },
      content: [{ type: 'text', text: 'Final answer' }],
    };
    const history = [answer, ...steps.toReversed(), prompt, previousPrompt];
    const events: KiloFeedEvent[] = [];
    const logs: string[] = [];
    let olderReads = 0;
    let recentReads = 0;
    const finished = Promise.withResolvers<void>();
    const native = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/api/event') {
          const frames = [
            { id: 'evt_connected', type: 'server.connected', data: {} },
            { id: 'evt_step', type: 'session.step.ended', data: { sessionID } },
            { id: 'evt_succeeded', type: 'session.execution.succeeded', data: { sessionID } },
          ].map(event => `data: ${JSON.stringify(event)}\n\n`);
          return new Response(frames.join(''), {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (url.pathname.endsWith('/message')) {
          const cursor = url.searchParams.get('cursor');
          const order = url.searchParams.get('order');
          if (cursor === null ? order !== 'desc' : order !== null)
            return new Response(null, { status: 400 });
          if (cursor === null) recentReads += 1;
          else {
            olderReads += 1;
            if (recentReads === 1 && scenario === 'http_error')
              return new Response(null, { status: 500 });
            if (scenario === 'history_exhausted')
              return Response.json({ data: [], cursor: { next: null } });
            if (scenario === 'cached' && olderReads > 2) return new Response(null, { status: 500 });
          }
          const start = cursor === null ? 0 : Number(cursor.slice('cursor '.length));
          const end = start + Number(url.searchParams.get('limit'));
          return Response.json({
            data: history
              .slice(start, end)
              .map(message =>
                message === answer && recentReads === 1
                  ? { ...answer, time: { created: answer.time.created }, content: [] }
                  : message
              ),
            cursor: { next: end < history.length ? `cursor ${end}` : null },
          });
        }
        return Response.json({
          data: { id: sessionID, location: { directory }, time: { created: 0, updated: 100 } },
        });
      },
    });
    const feed = createKilo2EventFeed({
      source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
      signal: AbortSignal.timeout(5000),
      onEvent(event) {
        events.push(event);
        if (event.type === 'session.idle') finished.resolve();
      },
      onFailure: () => finished.reject(new Error('Native feed ended before session.idle')),
      log: entry => logs.push(entry),
    });
    try {
      await feed.open();
      await finished.promise;
      const updates = events
        .filter(event => event.type === 'conversation.message.updated')
        .map(event => kilo2ConversationMessageSchema.parse(event.properties));
      if (scenario === 'history_exhausted') {
        expect(updates.at(-1)).toMatchObject({ sessionID, message: answer });
        expect(updates.at(-1)).not.toHaveProperty('parentID');
        expect(updates).toHaveLength(KILO_ACTIVITY_MESSAGE_LIMIT + 1);
        expect(olderReads).toBe(1);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain('reason=history_exhausted');
        return;
      }
      expect(updates.at(-1)).toMatchObject({ sessionID, parentID: prompt.id, message: answer });
      if (scenario === 'cached') {
        expect(updates).toHaveLength(KILO_ACTIVITY_MESSAGE_LIMIT + 1);
        expect(olderReads).toBe(2);
        expect(logs).toEqual([]);
      } else {
        expect(updates[0]).not.toHaveProperty('parentID');
        expect(updates.slice(KILO_ACTIVITY_MESSAGE_LIMIT)).toHaveLength(
          KILO_ACTIVITY_MESSAGE_LIMIT
        );
        expect(olderReads).toBe(3);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain('phase=parent_lookup_failed');
      }
    } finally {
      feed.close();
      await native.stop(true);
    }
  }
);

it('forwards an unchanged assistant projection once', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_local';
  const error = { type: 'provider.quota', message: 'Request failed', status: 402 };
  const events: KiloFeedEvent[] = [];
  let text = 'first';
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname.endsWith('/message'))
        return Response.json({
          data: [
            {
              id: 'msg_answer',
              type: 'assistant',
              time: { created: 2 },
              content: [{ type: 'text', text }],
              error,
            },
          ],
          cursor: { next: null },
        });
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onHarnessActivity: event => activity.push(event),
    onFailure() {},
  });
  const activity: HarnessActivityEvent[] = [];
  const updates = () => events.filter(event => event.type === 'conversation.message.updated');
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Native event did not arrive');
      await Bun.sleep(5);
    }
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.tool.started', { sessionID }));
    controller?.enqueue(frame('session.tool.ended', { sessionID }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => events.some(event => event.type === 'session.updated'));
    expect(updates()).toHaveLength(1);
    text = 'second';
    controller?.enqueue(frame('session.step.ended', { sessionID }));
    await until(() => updates().length === 2);
    expect(updates()[1].properties).toMatchObject({
      message: { id: 'msg_answer', error },
    });
    expect(updates()[1].properties).not.toHaveProperty('parentID');
    expect(activity[0].activity).toMatchObject({
      type: 'message',
      message: {
        id: 'msg_answer',
        sessionId: sessionID,
        error: { name: 'APIError', data: { statusCode: 402 } },
      },
    });
    // Each changed read reports the message, then its parts under the delta identity.
    expect(
      activity.map(event =>
        event.activity.type === 'part'
          ? `part:${event.activity.part.id}:${event.activity.part.text}`
          : event.activity.type
      )
    ).toEqual([
      'message',
      'part:msg_answer_text_0:first',
      'message',
      'part:msg_answer_text_0:second',
    ]);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('contains a throwing failure callback when the native stream ends', async () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let failures = 0;
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            controller = stream;
            stream.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
              )
            );
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      );
    },
  });
  const feed = createKilo2EventFeed({
    source: {
      server: { url: native.url.origin },
      directory: '/workspace',
      nativeRuntimeId: 'runtime_local',
    },
    signal: AbortSignal.timeout(5000),
    onEvent() {},
    onFailure() {
      failures += 1;
      throw new Error('Native feed failed');
    },
  });
  try {
    await feed.open();
    controller?.close();
    const deadline = Date.now() + 2000;
    while (failures === 0) {
      if (Date.now() > deadline) throw new Error('Feed failure was not reported');
      await Bun.sleep(5);
    }
    await Bun.sleep(20);
    expect(rejections).toEqual([]);
  } finally {
    process.off('unhandledRejection', onRejection);
    feed.close();
    await native.stop(true);
  }
});

it.each([
  ['provider.quota', 'insufficient_credits', 'user', 'insufficient_credits'],
  ['provider.rate-limit', 'rate_limited', 'provider', 'rate_limited'],
  ['provider.free-limit', 'account_quota_exceeded', 'provider', 'rate_limited'],
  ['provider.budget-limit', 'account_quota_exceeded', 'provider', 'rate_limited'],
  ['provider.model-budget-limit', 'account_quota_exceeded', 'provider', 'rate_limited'],
  ['provider.go-limit', 'account_quota_exceeded', 'provider', 'rate_limited'],
  ['provider.chatgpt-limit', 'chatgpt_usage_limit', 'user', 'chatgpt_usage_limit'],
  ['provider.internal', 'provider_unavailable', 'provider', 'managed_provider_unavailable'],
  ['provider.transport', 'provider_unavailable', 'provider', 'managed_provider_unavailable'],
  ['provider.invalid-output', 'provider_unavailable', 'provider', 'managed_provider_unavailable'],
  ['tool.result-missing', 'provider_unavailable', 'provider', 'managed_provider_unavailable'],
  ['output-limit', 'output_limit', 'provider', 'assistant_output_limit'],
  ['provider.unknown', 'provider_unavailable', 'provider', 'managed_provider_unavailable'],
  ['provider.auth', 'provider_authentication', 'platform', 'managed_provider_authentication'],
  ['provider.content-filter', 'content_filter', 'user', 'assistant_content_filter'],
  ['provider.timeout', 'timeout', 'provider', 'request_timeout'],
  ['provider.invalid-request', 'invalid_request', 'platform', 'assistant_invalid_request'],
  ['provider.unsupported-operation', 'invalid_request', 'platform', 'assistant_invalid_request'],
  ['provider.no-route', 'unknown', 'unknown', 'assistant_unknown'],
  ['permission.rejected', 'unknown', 'unknown', 'assistant_unknown'],
  ['tool.execution', 'unknown', 'unknown', 'assistant_unknown'],
  ['compaction.failed', 'unknown', 'unknown', 'assistant_unknown'],
  ['compaction.unavailable', 'unknown', 'unknown', 'assistant_unknown'],
  ['compaction.interrupted', 'unknown', 'unknown', 'assistant_unknown'],
  ['aborted', 'unknown', 'unknown', 'assistant_unknown'],
  ['tool.input-json', 'unknown', 'unknown', 'assistant_unknown'],
  ['tool.input-incomplete', 'unknown', 'unknown', 'assistant_unknown'],
  ['unknown', 'unknown', 'unknown', 'assistant_unknown'],
  ['provider.future-error', 'unknown', 'unknown', 'assistant_unknown'],
  ['constructor', 'unknown', 'unknown', 'assistant_unknown'],
] as const)(
  'classifies native %s through the shared failure pipeline',
  (type, assistantReason, responsibility, reason) => {
    const failure = classifyAssistantFailure(
      nativeTurnError({ type, message: 'Request failed' }),
      'managed'
    );
    expect(failure.reason).toBe(assistantReason);
    expect(
      classifyCloudAgentFailure({
        source: 'run',
        stage: 'agent_activity',
        code: 'assistant_error',
        assistantReason: failure.reason,
        providerOwnership: failure.providerOwnership,
      })
    ).toEqual({ responsibility, reason });
  }
);

it.each([
  ['provider.no-route', 'provider.no-route'],
  ['permission.rejected', 'permission.rejected'],
  ['tool.execution', 'tool.execution'],
  ['compaction.failed', 'compaction.failed'],
  ['compaction.unavailable', 'compaction.unavailable'],
  ['compaction.interrupted', 'compaction.interrupted'],
  ['aborted', 'aborted'],
  ['tool.input-json', 'tool.input-json'],
  ['tool.input-incomplete', 'tool.input-incomplete'],
  ['unknown', 'unknown'],
  ['provider.future-error', 'provider.future-error'],
  ['constructor', 'other'],
  ['provider.new-error', 'other'],
] as const)('keeps the native subtype %s as %s beside the raw message', (type, subtype) => {
  const translated = nativeTurnError({ type, message: 'Request failed' });
  expect(translated.data).toMatchObject({ message: 'Request failed', nativeType: subtype });
});

it('does not attach a native subtype once the structured error classifies the failure', () => {
  const translated = nativeTurnError({ type: 'provider.quota', message: 'Request failed' });
  expect(translated.data).not.toHaveProperty('nativeType');
});

it.each([
  [402, 'insufficient_credits'],
  [429, 'rate_limited'],
  [401, 'provider_authentication'],
  [403, 'provider_authentication'],
  [408, 'timeout'],
  [504, 'timeout'],
  [503, 'provider_unavailable'],
  [400, 'invalid_request'],
] as const)('preserves native HTTP %s ahead of type, name and message', (status, reason) => {
  const translated = nativeTurnError({
    type: 'provider.content-filter',
    name: 'ContextOverflowError',
    message: 'Rate limit reached',
    status,
  });
  expect(translated).toMatchObject({ name: 'APIError', data: { statusCode: status } });
  expect(classifyAssistantFailure(translated).reason).toBe(reason);
});

// Kilo v2 0.0.0-v2-141 sets `status` from the provider HTTP status, which is 200
// for an error inside a streamed response. It types the workspace-admin limit by
// its HTTP tag, not as `provider.chatgpt-limit`.
const CHATGPT_LIMIT_TEXT =
  'ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.';
const CHATGPT_WORKSPACE_LIMIT_TEXT =
  "You've reached the usage limit your ChatGPT workspace admin set for you. Ask them to raise it in the OpenAI Admin Console.";

it.each([
  { type: 'provider.chatgpt-limit', message: CHATGPT_LIMIT_TEXT },
  { type: 'provider.chatgpt-limit', message: CHATGPT_LIMIT_TEXT, status: 200 },
  { type: 'provider.chatgpt-limit', message: CHATGPT_LIMIT_TEXT, status: 429 },
  { type: 'provider.rate-limit', message: CHATGPT_WORKSPACE_LIMIT_TEXT },
  { type: 'provider.quota', message: CHATGPT_WORKSPACE_LIMIT_TEXT },
  { type: 'provider.rate-limit', message: CHATGPT_WORKSPACE_LIMIT_TEXT, status: 429 },
  {
    type: 'provider.no-route',
    message: 'The ChatGPT user has reached their Subscription Sharing usage limit',
  },
])('classifies the native ChatGPT usage limit %j', error => {
  const translated = nativeTurnError(error);
  expect(translated.data.message).toBe(
    'The ChatGPT usage limit was reached; check usage in ChatGPT settings'
  );
  const failure = classifyAssistantFailure(translated, 'managed');
  expect(failure.reason).toBe('chatgpt_usage_limit');
  expect(failure.terminalCode).toBeUndefined();
  expect(
    classifyCloudAgentFailure({
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      assistantReason: failure.reason,
      providerOwnership: failure.providerOwnership,
    })
  ).toEqual({ responsibility: 'user', reason: 'chatgpt_usage_limit' });
});

it.each(['Rate limit reached', 'Request timed out', 'insufficient credits'])(
  'does not replace a native invalid-request identity with %s',
  message => {
    for (const status of [undefined, 400, 413]) {
      for (const prefix of ['', '[BYOK] ']) {
        const failure = classifyAssistantFailure(
          nativeTurnError({
            type: 'provider.invalid-request',
            message: `${prefix}${message}`,
            status,
          }),
          'managed'
        );
        expect(failure.reason).toBe('invalid_request');
        expect(failure.terminalCode).toBeUndefined();
        expect(failure.providerOwnership).toBe(prefix ? 'byok' : 'managed');
        expect(
          classifyCloudAgentFailure({
            source: 'run',
            stage: 'agent_activity',
            code: 'assistant_error',
            assistantReason: failure.reason,
            providerOwnership: failure.providerOwnership,
          })
        ).toEqual({
          responsibility: prefix ? 'user' : 'platform',
          reason: 'assistant_invalid_request',
        });
      }
    }
  }
);

// Kilo v2 0.0.0-v2-77 reports every model catalog load failure with this text.
const catalogFailure = (detail: string) =>
  `Failed to load the Kilo model catalog (${detail}). Check your connection and credentials.`;
const catalogSafeMessages = new Map([
  [catalogFailure('HTTP 404'), 'The Kilo model catalog could not be loaded (HTTP 404)'],
  [
    `SessionRunnerModel.ModelUnavailableError: ${catalogFailure('HTTP 404')}`,
    'The Kilo model catalog could not be loaded (HTTP 404)',
  ],
  [catalogFailure('HTTP 500'), 'The Kilo model catalog could not be loaded (HTTP 500)'],
  [catalogFailure('HTTP 408'), 'The Kilo model catalog could not be loaded (HTTP 408)'],
  [catalogFailure('schema'), 'The Kilo model catalog could not be loaded (unreadable response)'],
  [
    `SessionRunnerModel.ModelUnavailableError: ${catalogFailure('schema')}`,
    'The Kilo model catalog could not be loaded (unreadable response)',
  ],
  [
    `SessionRunnerModel.ModelNotSelectedError: ${catalogFailure('schema')}`,
    'The Kilo model catalog could not be loaded (unreadable response)',
  ],
  [catalogFailure('network'), 'The Kilo model catalog could not be loaded (network error)'],
]);

it.each([
  [catalogFailure('HTTP 404'), 'model_catalog_unavailable'],
  [
    `SessionRunnerModel.ModelUnavailableError: ${catalogFailure('HTTP 404')}`,
    'model_catalog_unavailable',
  ],
  [catalogFailure('HTTP 503'), 'provider_unavailable'],
  [catalogFailure('HTTP 500'), 'model_catalog_unavailable'],
  [catalogFailure('HTTP 408'), 'model_catalog_unavailable'],
  [catalogFailure('schema'), 'model_catalog_unavailable'],
  [
    `SessionRunnerModel.ModelUnavailableError: ${catalogFailure('schema')}`,
    'model_catalog_unavailable',
  ],
  [
    `SessionRunnerModel.ModelNotSelectedError: ${catalogFailure('schema')}`,
    'model_catalog_unavailable',
  ],
  [
    'Cannot initialize kilo/example: Failed to load the Kilo model catalog (schema). Check your connection and credentials.',
    'unknown',
  ],
  [`Request failed: ${catalogFailure('schema')}`, 'unknown'],
  [catalogFailure('unauthorized'), 'provider_authentication'],
  ['Model unavailable: kilo/nvidia/nemotron-3-ultra-550b-a55b:free', 'model_unavailable'],
  [
    'SessionRunnerModel.ModelUnavailableError: Model unavailable: kilo/example',
    'model_unavailable',
  ],
  [
    'Variant unavailable for kilo/nvidia/nemotron-3.5-super-vl:free: instant',
    'variant_unsupported',
  ],
  [
    'SessionRunnerModel.VariantUnavailableError: Variant unavailable for kilo/example: instant',
    'variant_unsupported',
  ],
  ['Request failed: Model unavailable: kilo/example', 'unknown'],
  [catalogFailure('HTTP 401'), 'provider_authentication'],
  [catalogFailure('network'), 'model_catalog_unavailable'],
  ['No model is selected', 'unknown'],
] as const)('classifies a native no-route failure %s as %s', (message, reason) => {
  const failure = classifyAssistantFailure(nativeTurnError({ type: 'provider.no-route', message }));
  expect(failure.reason).toBe(reason);
  if (reason === 'model_unavailable') expect(failure.terminalCode).toBe('model_missing');
  if (reason === 'model_catalog_unavailable') {
    expect(failure.safeMessage).toBe(catalogSafeMessages.get(message)!);
    expect(classifyAssistantFailure(failure.safeMessage)).toEqual(failure);
    expect(failure.terminalCode).toBeUndefined();
  }
  if (reason === 'variant_unsupported') {
    expect(failure.safeMessage).toBe('The selected model does not support the selected variant');
    expect(failure.terminalCode).toBeUndefined();
    expect(
      classifyCloudAgentFailure({
        source: 'run',
        stage: 'agent_activity',
        code: 'assistant_error',
        assistantReason: failure.reason,
        providerOwnership: failure.providerOwnership,
      })
    ).toEqual({ responsibility: 'platform', reason: 'variant_unsupported' });
  }
});

// Kilo v2 0.0.0-v2-141 reports each team catalog failure kind with a fixed text.
// The organization kind means the account profile does not list the session's
// organization that admission accepted. All kinds are platform faults.
const ORGANIZATION_MISSING_TEXT =
  'The selected Kilo team is no longer available. Select another team or clear the team selection.';
const TEAM_CATALOG_TEXTS = [
  'Not signed in to Kilo Gateway. Sign in to load the team model catalog.',
  "The selected Kilo team conflicts with the team of the Kilo token. Select the token's team or use another token.",
  'This Kilo account has no personal account. Select a team to load its model catalog.',
];

it.each([
  [ORGANIZATION_MISSING_TEXT, 'organization_unavailable', 'platform'],
  [
    `SessionRunnerModel.ModelUnavailableError: ${ORGANIZATION_MISSING_TEXT}`,
    'organization_unavailable',
    'platform',
  ],
  ...TEAM_CATALOG_TEXTS.flatMap(text => [
    [text, 'model_catalog_unavailable', 'platform'] as const,
    [
      `SessionRunnerModel.ModelUnavailableError: ${text}`,
      'model_catalog_unavailable',
      'platform',
    ] as const,
  ]),
] as const)('classifies the native team catalog failure %s as %s', (message, reason, owner) => {
  const translated = nativeTurnError({ type: 'provider.no-route', message });
  const failure = classifyAssistantFailure(translated, 'managed');
  expect(failure.reason).toBe(reason);
  expect(failure.terminalCode).toBeUndefined();
  expect(failure.safeMessage).toBe(
    reason === 'organization_unavailable'
      ? 'The organization for this session is not available to this account'
      : 'The Kilo model catalog could not be loaded'
  );
  expect(
    classifyCloudAgentFailure({
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      assistantReason: failure.reason,
      providerOwnership: failure.providerOwnership,
    })
  ).toEqual({ responsibility: owner, reason });
});

it('skips re-hashing and activity projection for unchanged settled assistant messages', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_local';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let messageReads = 0;
  const messages: Record<string, unknown>[] = [
    { id: 'msg_user', type: 'user', time: { created: 1 }, text: 'hello' },
    {
      id: 'msg_done',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        { type: 'text', text: 'answer' },
        {
          type: 'tool',
          id: 'call_old',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'pwd' },
            content: [
              { type: 'text', text: 'output one' },
              { type: 'text', text: 'output two' },
            ],
          },
        },
      ],
    },
  ];
  const frame = (type: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname.endsWith('/message')) {
        messageReads++;
        return Response.json({ data: messages, cursor: { next: null } });
      }
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Native event did not arrive');
      await Bun.sleep(5);
    }
  }
  const renamedCount = () => events.filter(event => event.type === 'session.updated').length;
  const projectedMessages = () =>
    events.filter(event => event.type === 'conversation.message.updated');
  const originalStringify = JSON.stringify;
  const originalJoin = Array.prototype.join;
  let hashInputs = 0;
  let toolOutputJoins = 0;
  try {
    await feed.open();
    controller?.enqueue(frame('session.execution.updated', { sessionID }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => renamedCount() === 1);
    expect(messageReads).toBe(1);
    expect(projectedMessages()).toHaveLength(1);

    JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && 'message' in value && 'parentID' in value)
        hashInputs++;
      return originalStringify(value, rest[0] as never, rest[1] as never);
    }) as typeof JSON.stringify;
    Array.prototype.join = function (this: unknown[], separator?: string) {
      const values = Array.from(this);
      if (
        separator === '\n' &&
        values.length === 2 &&
        values[0] === 'output one' &&
        values[1] === 'output two'
      )
        toolOutputJoins++;
      return originalJoin.call(this, separator);
    } as typeof Array.prototype.join;

    controller?.enqueue(frame('session.execution.updated', { sessionID }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => renamedCount() === 2);
    expect(messageReads).toBe(2);
    expect(hashInputs).toBe(0);
    expect(toolOutputJoins).toBe(0);
    expect(projectedMessages()).toHaveLength(1);

    messages[1] = { ...messages[1], time: { created: 2, completed: 4 } };
    hashInputs = 0;
    toolOutputJoins = 0;
    controller?.enqueue(frame('session.execution.updated', { sessionID }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => renamedCount() === 3);
    expect(hashInputs).toBe(1);
    expect(toolOutputJoins).toBe(1);
    expect(projectedMessages()).toHaveLength(2);
  } finally {
    JSON.stringify = originalStringify;
    Array.prototype.join = originalJoin;
    feed.close();
    await native.stop(true);
  }
});

it('restricts step starts to their message and emits each pending permission once', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_local';
  const events: KiloFeedEvent[] = [];
  const activity: HarnessActivityEvent[] = [];
  let pending = [{ id: 'req_first', sessionID, action: 'shell', resources: ['pwd'] }];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname === '/api/permission/request') return Response.json({ data: pending });
      if (pathname.endsWith('/message'))
        return Response.json({
          data: ['msg_old', 'msg_current'].map((id, index) => ({
            id,
            type: 'assistant',
            time: { created: index + 1 },
            content: [{ type: 'text', text: id }],
          })),
          cursor: { next: null },
        });
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onHarnessActivity: event => activity.push(event),
    onFailure() {},
  });
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Native event did not arrive');
      await Bun.sleep(5);
    }
  }
  const permissions = () =>
    events.filter(event => event.type === 'permission.asked').map(event => event.properties.id);
  try {
    await feed.open();
    controller?.enqueue(
      frame('session.step.started', { sessionID, assistantMessageID: 'msg_current' })
    );
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => events.some(event => event.type === 'session.updated'));
    expect(
      events
        .filter(event => event.type === 'conversation.message.updated')
        .map(event => event.properties.message)
    ).toEqual([expect.objectContaining({ id: 'msg_current' })]);
    expect(activity.map(event => event.activity.type)).toEqual(['message']);
    controller?.enqueue(frame('session.step.ended', { sessionID }));
    await until(() => activity.filter(event => event.activity.type === 'part').length === 2);
    controller?.enqueue(frame('permission.asked', { sessionID, action: 'shell' }));
    await until(() => permissions().length === 1);
    pending.push({ id: 'req_second', sessionID, action: 'shell', resources: ['ls'] });
    controller?.enqueue(frame('permission.asked', { sessionID, action: 'shell' }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => events.filter(event => event.type === 'session.updated').length === 2);
    expect(permissions()).toEqual(['req_first', 'req_second']);
    pending = [{ id: 'req_other', sessionID: 'ses_other', action: 'shell', resources: ['ls'] }];
    controller?.enqueue(frame('permission.asked', { sessionID, action: 'shell' }));
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await until(() => events.filter(event => event.type === 'session.updated').length === 3);
    expect(permissions()).toEqual(['req_first', 'req_second']);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('reuses cached session metadata and invalidates it on lifecycle events', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sessionReads = 0;
  const frame = (type: string, data: Record<string, unknown> = {}) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: 'evt_' + type, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message'))
        return Response.json({ data: [], cursor: { next: null } });
      sessionReads += 1;
      return Response.json({
        data: {
          id: url.pathname.split('/').at(-1),
          title: `title-${sessionReads}`,
          location: { directory },
          time: { created: 0, updated: sessionReads },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitFor(predicate: () => boolean) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error('Native event did not arrive');
  }
  const sourceCount = () => events.filter(event => event.type === 'conversation.source').length;
  const retryCount = () =>
    events.filter(
      event =>
        event.type === 'session.status' &&
        (event.properties.status as { type?: string } | undefined)?.type === 'retry'
    ).length;
  const retryFrame = (sessionID: string) =>
    frame('session.retry.scheduled', {
      sessionID,
      attempt: 1,
      at: 20,
      error: { message: 'retry' },
    });
  try {
    await feed.open();
    const sessionID = 'ses_cached';
    controller?.enqueue(frame('session.step.started', { sessionID, assistantMessageID: 'msg_a' }));
    await waitFor(() => sourceCount() === 1);
    expect(sessionReads).toBe(1);

    controller?.enqueue(frame('session.step.ended', { sessionID }));
    controller?.enqueue(retryFrame(sessionID));
    await waitFor(() => retryCount() === 1);
    expect(sourceCount()).toBe(1);
    controller?.enqueue(frame('session.execution.updated', { sessionID }));
    controller?.enqueue(retryFrame(sessionID));
    await waitFor(() => retryCount() === 2);
    expect(sourceCount()).toBe(1);
    expect(sessionReads).toBe(1);

    controller?.enqueue(frame('session.execution.started', { sessionID }));
    await waitFor(() => sourceCount() === 2);
    expect(sessionReads).toBe(2);

    controller?.enqueue(frame('session.renamed', { sessionID }));
    await waitFor(() => events.some(event => event.type === 'session.updated'));
    expect(sessionReads).toBe(3);
    expect(sourceCount()).toBe(3);
    expect(events.find(event => event.type === 'session.updated')?.properties.info).toMatchObject({
      title: 'title-3',
    });

    controller?.enqueue(frame('session.updated', { sessionID }));
    await waitFor(() => sourceCount() === 4);
    expect(sessionReads).toBe(4);
    controller?.enqueue(frame('session.created', { sessionID }));
    await waitFor(() => events.some(event => event.type === 'session.created'));
    expect(sessionReads).toBe(5);
    expect(sourceCount()).toBe(5);

    let expectedSources = sourceCount();
    let expectedReads = sessionReads;
    for (const type of ['session.model.selected', 'session.agent.selected', 'session.moved']) {
      controller?.enqueue(frame(type, { sessionID }));
      expectedSources += 1;
      expectedReads += 1;
      await waitFor(() => sourceCount() === expectedSources);
      expect(sessionReads).toBe(expectedReads);
    }

    controller?.enqueue(frame('session.deleted', { sessionID }));
    await waitFor(() => events.some(event => event.type === 'session.deleted'));
    expect(sessionReads).toBe(8);
    expect(sourceCount()).toBe(8);
    controller?.enqueue(retryFrame(sessionID));
    await waitFor(() => retryCount() === 3);
    expect(sessionReads).toBe(9);
    expect(sourceCount()).toBe(9);
  } finally {
    feed.close();
    await native.stop(true);
  }
});
it('fetches session metadata and messages concurrently while preserving event order', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_concurrent';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sessionSawMessageRequest = false;
  const messageRequested = Promise.withResolvers<void>();
  const frame = (type: string, data: Record<string, unknown> = {}) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname.endsWith('/message')) {
        messageRequested.resolve();
        return Response.json({
          data: [
            {
              id: 'msg_answer',
              type: 'assistant',
              time: { created: 2, completed: 3 },
              content: [{ type: 'text', text: 'hello' }],
            },
          ],
          cursor: { next: null },
        });
      }
      const sawMessageRequest = await Promise.race([
        messageRequested.promise.then(() => true),
        new Promise<boolean>(resolve => {
          if (request.signal.aborted) resolve(false);
          else request.signal.addEventListener('abort', () => resolve(false), { once: true });
        }),
      ]);
      sessionSawMessageRequest = sawMessageRequest;
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 20 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitFor(predicate: () => boolean) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error('Native event did not arrive');
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.step.ended', { sessionID }));
    await waitFor(() => events.some(event => event.type === 'conversation.message.updated'));
    expect(sessionSawMessageRequest).toBe(true);
    const sourceIndex = events.findIndex(event => event.type === 'conversation.source');
    const messageIndex = events.findIndex(event => event.type === 'conversation.message.updated');
    expect(sourceIndex).toBeGreaterThanOrEqual(0);
    expect(sourceIndex).toBeLessThan(messageIndex);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('aborts prefetched reads when the session read or emit fails', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_prefetch_abort';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let messageAborted = false;
  const messageRequested = Promise.withResolvers<void>();
  const messageAbortedSignal = Promise.withResolvers<void>();
  const frame = (type: string, data: Record<string, unknown> = {}) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (pathname.endsWith('/message')) {
        messageRequested.resolve();
        request.signal.addEventListener(
          'abort',
          () => {
            messageAborted = true;
            messageAbortedSignal.resolve();
          },
          { once: true }
        );
        await messageAbortedSignal.promise;
        return Response.json({ data: [], cursor: { next: null } });
      }
      await messageRequested.promise;
      return new Response(null, { status: 503 });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitFor(predicate: () => boolean) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error('Prefetched message request was not aborted');
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.step.ended', { sessionID }));
    await waitFor(() => messageAborted);
    expect(events.some(event => event.type === 'conversation.source')).toBe(false);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

async function waitForTest(predicate: () => boolean, message: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await Bun.sleep(5);
  }
}

async function stallUntilAborted(request: Request, aborted: Set<string>) {
  const pathname = new URL(request.url).pathname;
  if (request.signal.aborted) {
    aborted.add(pathname);
    return;
  }
  const stopped = Promise.withResolvers<void>();
  request.signal.addEventListener(
    'abort',
    () => {
      aborted.add(pathname);
      stopped.resolve();
    },
    { once: true }
  );
  await stopped.promise;
}

it('bounds stalled message reads on terminal events and still emits turn close', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_terminal_stall';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  const aborted = new Set<string>();
  let failures = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>, id = `evt_${type}`) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id, type, data, created: 10, location: { directory } })}\n\n`
    );
  const messagePath = `/api/session/${sessionID}/message`;
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname === messagePath) {
        await stallUntilAborted(request, aborted);
        return new Response(null, { status: 503 });
      }
      if (url.pathname === `/api/session/${sessionID}`)
        return Response.json({
          data: { id: sessionID, location: { directory }, time: { created: 0, updated: 10 } },
        });
      return new Response(null, { status: 404 });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    readTimeoutMs: 100,
    log: line => logs.push(line),
    onEvent: event => events.push(event),
    onFailure() {
      failures += 1;
    },
  });
  try {
    await feed.open();
    controller?.enqueue(frame('session.execution.succeeded', { sessionID }, 'evt_succeeded'));
    await waitForTest(
      () => events.some(event => event.type === 'session.turn.close'),
      'Terminal turn close was dropped after the read stalled'
    );
    await waitForTest(() => logs.some(line => line.includes('phase=frame_failed')), 'No timeout');
    await waitForTest(() => aborted.has(messagePath), 'Stalled message read was not aborted');
    expect(events.some(event => event.type === 'conversation.source')).toBe(true);
    expect(events.find(event => event.type === 'session.status')?.properties).toEqual({
      sessionID,
      status: { type: 'idle' },
    });
    expect(events.find(event => event.type === 'session.turn.close')?.properties).toMatchObject({
      sessionID,
      reason: 'completed',
    });
    expect(events.some(event => event.type === 'session.idle')).toBe(true);

    controller?.enqueue(frame('command.updated', {}, 'evt_updated'));
    await waitForTest(
      () => events.some(event => event.type === 'command.updated'),
      'Feed stopped consuming frames after the timed-out read'
    );
    expect(failures).toBe(0);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('cancels sibling prefetched reads when a synthetic notice read stalls', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_synthetic_stall';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  const aborted = new Set<string>();
  let failures = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const sessionPath = `/api/session/${sessionID}`;
  const messagePath = `${sessionPath}/message/msg_notice`;
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname === sessionPath || url.pathname === messagePath) {
        await stallUntilAborted(request, aborted);
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    readTimeoutMs: 100,
    log: line => logs.push(line),
    onEvent: event => events.push(event),
    onFailure() {
      failures += 1;
    },
  });
  try {
    await feed.open();
    controller?.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ id: 'evt_notice', type: 'session.synthetic', created: 10, data: { sessionID, text: 'notice' }, location: { directory } })}\n\n`
      )
    );
    await waitForTest(() => logs.some(line => line.includes('phase=frame_failed')), 'No timeout');
    await waitForTest(
      () => aborted.has(sessionPath) && aborted.has(messagePath),
      'Stalled synthetic reads were not both aborted'
    );
    expect(events.some(event => event.type === 'conversation.source')).toBe(false);

    controller?.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ id: 'evt_updated', type: 'command.updated', data: {}, created: 11, location: { directory } })}\n\n`
      )
    );
    await waitForTest(
      () => events.some(event => event.type === 'command.updated'),
      'Feed stopped consuming frames after the synthetic timeout'
    );
    expect(failures).toBe(0);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('bounds stalled session reads on retry events and still emits retry status', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_retry_stall';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  const aborted = new Set<string>();
  let failures = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const sessionPath = `/api/session/${sessionID}`;
  const frame = (type: string, data: Record<string, unknown>, id = `evt_${type}`) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname === sessionPath) {
        await stallUntilAborted(request, aborted);
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    readTimeoutMs: 100,
    log: line => logs.push(line),
    onEvent: event => events.push(event),
    onFailure() {
      failures += 1;
    },
  });
  try {
    await feed.open();
    controller?.enqueue(
      frame(
        'session.retry.scheduled',
        { sessionID, attempt: 1, at: 20, error: { message: 'retry' } },
        'evt_retry'
      )
    );
    await waitForTest(
      () =>
        events.some(
          event =>
            event.type === 'session.status' &&
            (event.properties.status as { type?: string } | undefined)?.type === 'retry'
        ),
      'Retry status was dropped after the session read stalled'
    );
    await waitForTest(() => logs.some(line => line.includes('phase=frame_failed')), 'No timeout');
    await waitForTest(() => aborted.has(sessionPath), 'Stalled session read was not aborted');

    controller?.enqueue(frame('command.updated', {}, 'evt_updated'));
    await waitForTest(
      () => events.some(event => event.type === 'command.updated'),
      'Feed stopped consuming frames after the retry timeout'
    );
    expect(failures).toBe(0);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('bounds stalled permission pending-list reads without closing the feed', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_permission_stall';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  const aborted = new Set<string>();
  let failures = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>, id = `evt_${type}`) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected', {}));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname === '/api/permission/request') {
        await stallUntilAborted(request, aborted);
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    readTimeoutMs: 100,
    log: line => logs.push(line),
    onEvent: event => events.push(event),
    onFailure() {
      failures += 1;
    },
  });
  try {
    await feed.open();
    controller?.enqueue(frame('permission.asked', { sessionID, action: 'shell' }, 'evt_perm'));
    await waitForTest(() => logs.some(line => line.includes('phase=frame_failed')), 'No timeout');
    await waitForTest(
      () => aborted.has('/api/permission/request'),
      'Stalled permission read was not aborted'
    );
    expect(events.some(event => event.type === 'permission.asked')).toBe(false);

    controller?.enqueue(frame('command.updated', {}, 'evt_updated'));
    await waitForTest(
      () => events.some(event => event.type === 'command.updated'),
      'Feed stopped consuming frames after the permission timeout'
    );
    expect(failures).toBe(0);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('bounds cached sessions with LRU eviction and a finite TTL', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sessionReads = 0;
  const frame = (sessionID: string) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${sessionID}`, type: 'session.retry.scheduled', data: { sessionID, attempt: 1, at: 20, error: { message: 'retry' } }, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      sessionReads += 1;
      return Response.json({
        data: {
          id: url.pathname.split('/').at(-1),
          location: { directory },
          time: { created: 0, updated: sessionReads },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitFor(predicate: () => boolean, attempts = 400) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error('Native event did not arrive');
  }
  const retryCount = () => events.filter(event => event.type === 'session.status').length;
  const originalNow = Date.now;
  let epoch = 100_000;
  try {
    await feed.open();
    Date.now = () => epoch;
    for (let index = 0; index < 256; index++) controller?.enqueue(frame(`ses_${index}`));
    await waitFor(() => retryCount() === 256);
    expect(sessionReads).toBe(256);

    controller?.enqueue(frame('ses_0'));
    await waitFor(() => retryCount() === 257);
    expect(sessionReads).toBe(256);
    controller?.enqueue(frame('ses_256'));
    await waitFor(() => retryCount() === 258);
    expect(sessionReads).toBe(257);
    controller?.enqueue(frame('ses_0'));
    await waitFor(() => retryCount() === 259);
    expect(sessionReads).toBe(257);
    controller?.enqueue(frame('ses_1'));
    await waitFor(() => retryCount() === 260);
    expect(sessionReads).toBe(258);

    epoch += 30_001;
    controller?.enqueue(frame('ses_0'));
    await waitFor(() => retryCount() === 261);
    expect(sessionReads).toBe(259);
  } finally {
    Date.now = originalNow;
    feed.close();
    await native.stop(true);
  }
});

it('coalesces a burst of deferred history reads per session and preserves order', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  const reads = new Map<string, number>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}_${String(data.sessionID)}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        const sessionID = url.pathname.split('/').at(-2) ?? '';
        reads.set(sessionID, (reads.get(sessionID) ?? 0) + 1);
        return Response.json({
          data: [
            {
              id: `msg_${sessionID}`,
              type: 'assistant',
              time: { created: 2, completed: 3 },
              content: [{ type: 'text', text: `answer-${sessionID}` }],
            },
          ],
          cursor: { next: null },
        });
      }
      return Response.json({
        data: {
          id: url.pathname.split('/').at(-1),
          location: { directory },
          time: { created: 0, updated: 10 },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    messageCoalesceMs: 10_000,
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    const a = 'ses_a';
    const b = 'ses_b';
    for (const [sessionID, type] of [
      [a, 'session.tool.started'],
      [b, 'session.tool.started'],
      [a, 'session.tool.ended'],
      [b, 'session.tool.ended'],
      [a, 'session.renamed'],
      [b, 'session.renamed'],
    ] as const)
      controller?.enqueue(frame(type, { sessionID }));
    await waitForTest(
      () => events.filter(event => event.type === 'session.updated').length === 2,
      'Burst session updates did not arrive'
    );
    expect(reads.get(a)).toBe(1);
    expect(reads.get(b)).toBe(1);
    expect(
      events.filter(event => event.type === 'conversation.source').map(event => event.properties)
    ).toEqual([
      expect.objectContaining({ sessionID: a }),
      expect.objectContaining({ sessionID: b }),
    ]);
    expect(
      events
        .filter(event => event.type === 'conversation.message.updated')
        .map(event => [event.properties.sessionID, (event.properties.message as { id: string }).id])
    ).toEqual([
      [a, `msg_${a}`],
      [b, `msg_${b}`],
    ]);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('marks the session dirty and runs a trailing fresh read with no later event', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_inflight';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let text = 'first';
  let reads = 0;
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const frame = (type: string, id = `evt_${type}`) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id, type, data: { sessionID }, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        reads += 1;
        const snapshot = text;
        if (reads === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        return Response.json({
          data: [
            {
              id: 'msg_answer',
              type: 'assistant',
              time: { created: 2, completed: 3 },
              content: [{ type: 'text', text: snapshot }],
            },
          ],
          cursor: { next: null },
        });
      }
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 10 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    readTimeoutMs: 1000,
    messageCoalesceMs: 1,
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.tool.started', 'evt_first'));
    await firstStarted.promise;
    text = 'final';
    controller?.enqueue(frame('session.tool.ended', 'evt_second'));
    await waitForTest(
      () =>
        events.some(
          event =>
            event.type === 'conversation.event' &&
            (event.properties.event as { id?: string }).id === 'evt_second'
        ),
      'Second event was not translated while the first read was in flight'
    );
    await Bun.sleep(0);
    releaseFirst.resolve();
    await waitForTest(
      () =>
        events.some(
          event =>
            event.type === 'conversation.message.updated' &&
            (event.properties.message as { content?: { text?: string }[] }).content?.[0]?.text ===
              'final'
        ),
      'Trailing fresh read did not emit the final update'
    );
    expect(reads).toBe(2);
    const updates = events.filter(event => event.type === 'conversation.message.updated');
    expect(updates).toHaveLength(1);
    expect(updates[0].properties).toMatchObject({
      sessionID,
      message: { content: [{ type: 'text', text: 'final' }] },
    });
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('cancels pending history work on session deletion and feed close', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  const aborted = new Set<string>();
  const started = new Map<string, PromiseWithResolvers<void>>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const frame = (type: string, sessionID: string) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}_${sessionID}`, type, data: { sessionID }, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        const sessionID = url.pathname.split('/').at(-2) ?? '';
        started.get(sessionID)?.resolve();
        await stallUntilAborted(request, aborted);
        return new Response(null, { status: 503 });
      }
      return Response.json({
        data: {
          id: url.pathname.split('/').at(-1),
          location: { directory },
          time: { created: 0, updated: 10 },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    readTimeoutMs: 1000,
    messageCoalesceMs: 1,
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    const deletedSession = 'ses_deleted';
    const closeSession = 'ses_closed';
    started.set(deletedSession, Promise.withResolvers<void>());
    started.set(closeSession, Promise.withResolvers<void>());
    controller?.enqueue(frame('session.tool.started', deletedSession));
    await started.get(deletedSession)?.promise;
    controller?.enqueue(frame('session.deleted', deletedSession));
    await waitForTest(
      () => aborted.has(`/api/session/${deletedSession}/message`),
      'Pending read was not aborted on session deletion'
    );
    await waitForTest(
      () => events.some(event => event.type === 'session.deleted'),
      'Session deletion was not forwarded'
    );
    expect(
      events.some(
        event =>
          event.type === 'conversation.message.updated' &&
          event.properties.sessionID === deletedSession
      )
    ).toBe(false);

    controller?.enqueue(frame('session.tool.started', closeSession));
    await started.get(closeSession)?.promise;
    feed.close();
    await waitForTest(
      () => aborted.has(`/api/session/${closeSession}/message`),
      'Pending read was not aborted on feed close'
    );
    expect(
      events.some(
        event =>
          event.type === 'conversation.message.updated' &&
          event.properties.sessionID === closeSession
      )
    ).toBe(false);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('does not retain a failed deferred history read and recovers on the next event', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_failure';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let reads = 0;
  const firstRead = Promise.withResolvers<void>();
  const frame = (type: string) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data: { sessionID }, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        reads += 1;
        if (reads === 1) {
          firstRead.resolve();
          return new Response('unavailable', { status: 500 });
        }
        return Response.json({
          data: [
            {
              id: 'msg_answer',
              type: 'assistant',
              time: { created: 2, completed: 3 },
              content: [{ type: 'text', text: 'recovered' }],
            },
          ],
          cursor: { next: null },
        });
      }
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 10 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    messageCoalesceMs: 1,
    log: line => logs.push(line),
    onEvent: event => events.push(event),
    onFailure() {},
  });
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.tool.started'));
    await firstRead.promise;
    await waitForTest(
      () => logs.some(line => line.includes('phase=frame_failed')),
      'Failed deferred read did not report'
    );
    controller?.enqueue(frame('session.tool.ended'));
    await waitForTest(
      () => events.some(event => event.type === 'conversation.message.updated'),
      'Next event did not recover from the failed read'
    );
    expect(reads).toBe(2);
    expect(
      events.find(event => event.type === 'conversation.message.updated')?.properties
    ).toMatchObject({ sessionID, message: { content: [{ type: 'text', text: 'recovered' }] } });
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('runs a trailing history read when deltas mark the session stale during rendering', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_stale_render';
  const events: KiloFeedEvent[] = [];
  const activities: HarnessActivityEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const lookupStarted = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  let messageReads = 0;
  const frame = (type: string, id: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        if (url.searchParams.get('cursor')) {
          lookupStarted.resolve();
          await releaseLookup.promise;
          return Response.json({
            data: [{ id: 'msg_prompt', type: 'user', text: 'Run', time: { created: 1 } }],
            cursor: { next: null },
          });
        }
        messageReads += 1;
        if (messageReads === 1)
          return Response.json({
            data: [
              {
                id: 'msg_answer',
                type: 'assistant',
                time: { created: 2 },
                content: [{ type: 'text', text: 'old' }],
              },
            ],
            cursor: { next: 'cursor_old' },
          });
        return Response.json({
          data: [
            {
              id: 'msg_answer',
              type: 'assistant',
              time: { created: 2, completed: 3 },
              content: [{ type: 'text', text: 'new' }],
            },
            { id: 'msg_prompt', type: 'user', text: 'Run', time: { created: 1 } },
          ],
          cursor: { next: null },
        });
      }
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 10 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    messageCoalesceMs: 1,
    readTimeoutMs: 1000,
    onEvent: event => events.push(event),
    onHarnessActivity: event => activities.push(event),
    onFailure() {},
  });
  const updateTexts = () =>
    events
      .filter(event => event.type === 'conversation.message.updated')
      .map(
        event => (event.properties.message as { content?: { text?: string }[] }).content?.[0]?.text
      );
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.tool.started', 'evt_tool', { sessionID }));
    await lookupStarted.promise;
    controller?.enqueue(
      frame('session.text.delta', 'evt_delta', {
        sessionID,
        assistantMessageID: 'msg_answer',
        ordinal: 0,
        delta: 'new',
      })
    );
    await waitForTest(
      () => activities.some(event => event.activity.type === 'delta'),
      'Delta was not translated while rendering'
    );
    releaseLookup.resolve();
    await waitForTest(
      () => updateTexts().includes('new'),
      'Stale render did not trigger a trailing fresh projection'
    );
    expect(updateTexts()).toEqual(['old', 'new']);
    expect(messageReads).toBe(2);
  } finally {
    releaseLookup.resolve();
    feed.close();
    await native.stop(true);
  }
});

it('requeues only deferred and unrendered tickets after a stale render', () => {
  const tickets = [
    { id: 'deferred-rendered', kind: 'deferred' as const, rendered: true },
    { id: 'deferred-pending', kind: 'deferred' as const, rendered: false },
    { id: 'immediate-rendered', kind: 'immediate' as const, rendered: true },
    { id: 'immediate-pending', kind: 'immediate' as const, rendered: false },
  ];
  expect(selectStaleHistoryTickets(tickets).map(ticket => ticket.id)).toEqual([
    'deferred-rendered',
    'deferred-pending',
    'immediate-pending',
  ]);
});

// Immediate events drain queued and in-flight history before enqueueing their
// own ticket, so through the feed a stale batch cannot mix an immediate ticket
// with deferred ones. The selector test above covers the rendered-immediate
// filter; this test covers the reachable stale-deferred trailing read leaving
// the earlier completed immediate projection untouched.
it('does not re-render a completed immediate projection when a later stale render requeues', async () => {
  const directory = '/workspace';
  const sessionID = 'ses_stale_mixed';
  const events: KiloFeedEvent[] = [];
  const activities: HarnessActivityEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const lookupStarted = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  let messageReads = 0;
  const frame = (type: string, id: string, data: Record<string, unknown>) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        if (url.searchParams.get('cursor')) {
          lookupStarted.resolve();
          await releaseLookup.promise;
          return Response.json({
            data: [{ id: 'msg_prompt', type: 'user', text: 'Run', time: { created: 1 } }],
            cursor: { next: null },
          });
        }
        messageReads += 1;
        if (messageReads === 1)
          return Response.json({
            data: [
              {
                id: 'msg_step',
                type: 'assistant',
                time: { created: 2, completed: 3 },
                content: [{ type: 'text', text: 'step' }],
              },
            ],
            cursor: { next: null },
          });
        if (messageReads === 2)
          return Response.json({
            data: [
              {
                id: 'msg_answer',
                type: 'assistant',
                time: { created: 4 },
                content: [{ type: 'text', text: 'old' }],
              },
            ],
            cursor: { next: 'cursor_old' },
          });
        return Response.json({
          data: [
            {
              id: 'msg_answer',
              type: 'assistant',
              time: { created: 4, completed: 5 },
              content: [{ type: 'text', text: 'new' }],
            },
            { id: 'msg_prompt', type: 'user', text: 'Run', time: { created: 1 } },
          ],
          cursor: { next: null },
        });
      }
      return Response.json({
        data: { id: sessionID, location: { directory }, time: { created: 0, updated: 10 } },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    messageCoalesceMs: 1,
    readTimeoutMs: 1000,
    onEvent: event => events.push(event),
    onHarnessActivity: event => activities.push(event),
    onFailure() {},
  });
  const updates = () => events.filter(event => event.type === 'conversation.message.updated');
  const updateTexts = () =>
    updates().map(
      event => (event.properties.message as { content?: { text?: string }[] }).content?.[0]?.text
    );
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    controller?.enqueue(
      frame('session.step.started', 'evt_step', {
        sessionID,
        assistantMessageID: 'msg_step',
      })
    );
    await waitForTest(
      () => updateTexts().includes('step'),
      'Immediate step projection did not render'
    );
    controller?.enqueue(frame('session.tool.started', 'evt_tool', { sessionID }));
    await lookupStarted.promise;
    controller?.enqueue(
      frame('session.text.delta', 'evt_delta', {
        sessionID,
        assistantMessageID: 'msg_answer',
        ordinal: 0,
        delta: 'new',
      })
    );
    await waitForTest(
      () => activities.some(event => event.activity.type === 'delta'),
      'Delta was not translated while rendering'
    );
    releaseLookup.resolve();
    await waitForTest(
      () => updateTexts().includes('new'),
      'Stale render did not trigger a trailing fresh projection'
    );
    expect(updateTexts()).toEqual(['step', 'old', 'new']);
    expect(
      activities.filter(
        event => event.activity.type === 'message' && event.activity.message.id === 'msg_step'
      )
    ).toHaveLength(1);
    expect(messageReads).toBe(3);
  } finally {
    releaseLookup.resolve();
    feed.close();
    await native.stop(true);
  }
});

it('bounds cached history state by session count and TTL while refreshing metadata', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  const reads = new Map<string, number>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let epoch = 1_000;
  const frame = (type: string, sessionID: string) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}_${sessionID}`, type, data: { sessionID }, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message')) {
        const sessionID = url.pathname.split('/').at(-2) ?? '';
        const count = (reads.get(sessionID) ?? 0) + 1;
        reads.set(sessionID, count);
        return Response.json({
          data: [
            {
              id: `msg_${sessionID}`,
              type: 'assistant',
              time: { created: 2, completed: 2 + count },
              content: [{ type: 'text', text: `${sessionID}-${count}` }],
            },
          ],
          cursor: { next: null },
        });
      }
      return Response.json({
        data: {
          id: url.pathname.split('/').at(-1),
          location: { directory },
          time: { created: 0, updated: 10 },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    messageCoalesceMs: 1,
    messageCacheTtlMs: 10,
    maxHistorySessions: 2,
    now: () => epoch,
    onEvent: event => events.push(event),
    onFailure() {},
  });
  const lastMessageText = () => {
    const update = events.filter(event => event.type === 'conversation.message.updated').at(-1);
    return (update?.properties.message as { content?: { text?: string }[] } | undefined)
      ?.content?.[0]?.text;
  };
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    controller?.enqueue(frame('session.tool.started', 'ses_1'));
    await waitForTest(() => lastMessageText() === 'ses_1-1', 'First session did not project');
    controller?.enqueue(frame('session.tool.started', 'ses_2'));
    await waitForTest(() => lastMessageText() === 'ses_2-1', 'Second session did not project');
    controller?.enqueue(frame('session.tool.started', 'ses_3'));
    await waitForTest(() => lastMessageText() === 'ses_3-1', 'Third session did not project');
    epoch += 11;
    controller?.enqueue(frame('session.tool.ended', 'ses_1'));
    await waitForTest(() => lastMessageText() === 'ses_1-2', 'Evicted session did not refresh');
    controller?.enqueue(frame('session.tool.ended', 'ses_2'));
    await waitForTest(() => lastMessageText() === 'ses_2-2', 'Expired session did not refresh');
    expect(reads).toEqual(
      new Map([
        ['ses_1', 2],
        ['ses_2', 2],
        ['ses_3', 1],
      ])
    );
  } finally {
    feed.close();
    await native.stop(true);
  }
});

it('emits session source only when metadata changes and retries after a throwing callback', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  const logs: string[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sessionReads = 0;
  const titles = new Map<string, string>([['ses_source', 'initial']]);
  let throwSource = false;
  let sources = 0;
  const frame = (type: string, data: Record<string, unknown> = {}) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${type}`, type, data, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(frame('server.connected'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      if (url.pathname.endsWith('/message'))
        return Response.json({ data: [], cursor: { next: null } });
      sessionReads += 1;
      const id = url.pathname.split('/').at(-1) ?? '';
      return Response.json({
        data: {
          id,
          title: titles.get(id) ?? `title-${id}`,
          location: { directory },
          time: { created: 0, updated: 10 },
        },
      });
    },
  });
  const options = {
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    log: (line: string) => logs.push(line),
    onEvent(event: KiloFeedEvent) {
      events.push(event);
      if (event.type !== 'conversation.source') return;
      sources += 1;
      if (throwSource) throw new Error('source callback failed');
    },
    onFailure() {},
  };
  const feed = createKilo2EventFeed(options);
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  const retryFrame = () =>
    frame('session.retry.scheduled', {
      sessionID: 'ses_source',
      attempt: 1,
      at: 20,
      error: { message: 'retry' },
    });
  let secondFeed: ReturnType<typeof createKilo2EventFeed> | undefined;
  try {
    await feed.open();
    const sessionID = 'ses_source';
    controller?.enqueue(retryFrame());
    await waitForTest(() => sources === 1, 'First source was not emitted');
    expect(sessionReads).toBe(1);

    titles.set(sessionID, 'changed');
    throwSource = true;
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await waitForTest(
      () => logs.some(line => line.includes('phase=frame_failed')),
      'Throwing source callback was not reported'
    );
    expect(sources).toBe(2);
    expect(sessionReads).toBe(2);

    throwSource = false;
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await waitForTest(
      () => sources === 3,
      'Changed metadata was not re-emitted after callback throw'
    );
    expect(sessionReads).toBe(3);
    expect(
      events.filter(event => event.type === 'conversation.source').at(-1)?.properties
    ).toMatchObject({ sessionID, source: { session: { title: 'changed' } } });

    controller?.enqueue(frame('session.renamed', { sessionID }));
    await waitForTest(
      () => events.filter(event => event.type === 'session.updated').length === 2,
      'Forced refresh did not update the session'
    );
    expect(sessionReads).toBe(4);
    expect(sources).toBe(3);

    titles.set(sessionID, 'changed-again');
    controller?.enqueue(frame('session.renamed', { sessionID }));
    await waitForTest(() => sources === 4, 'Changed metadata was not emitted');

    feed.close();
    secondFeed = createKilo2EventFeed(options);
    await secondFeed.open();
    controller?.enqueue(retryFrame());
    await waitForTest(() => sources === 5, 'New feed did not emit its first source');
    expect(
      events.filter(event => event.type === 'conversation.source').at(-1)?.properties
    ).toMatchObject({ sessionID, source: { session: { title: 'changed-again' } } });
  } finally {
    secondFeed?.close();
    feed.close();
    await native.stop(true);
  }
});

it('re-emits source metadata after session cache eviction and TTL expiry', async () => {
  const directory = '/workspace';
  const events: KiloFeedEvent[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sessionReads = 0;
  let epoch = 1_000;
  const frame = (sessionID: string) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_retry_${sessionID}`, type: 'session.retry.scheduled', data: { sessionID, attempt: 1, at: 20, error: { message: 'retry' } }, created: 10, location: { directory } })}\n\n`
    );
  const native = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/event')
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              stream.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, created: 1 })}\n\n`
                )
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      sessionReads += 1;
      const id = url.pathname.split('/').at(-1) ?? '';
      return Response.json({
        data: {
          id,
          title: `title-${id}`,
          location: { directory },
          time: { created: 0, updated: 10 },
        },
      });
    },
  });
  const feed = createKilo2EventFeed({
    source: { server: { url: native.url.origin }, directory, nativeRuntimeId: 'runtime_local' },
    signal: AbortSignal.timeout(5000),
    maxCachedSessions: 2,
    now: () => epoch,
    onEvent: event => events.push(event),
    onFailure() {},
  });
  const sources = () => events.filter(event => event.type === 'conversation.source').length;
  const retries = () =>
    events.filter(
      event =>
        event.type === 'session.status' &&
        (event.properties.status as { type?: string } | undefined)?.type === 'retry'
    ).length;
  async function waitForTest(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(message);
  }
  try {
    await feed.open();
    controller?.enqueue(frame('ses_a'));
    controller?.enqueue(frame('ses_b'));
    await waitForTest(() => retries() === 2, 'Initial sessions did not retry');
    expect(sources()).toBe(2);
    expect(sessionReads).toBe(2);

    controller?.enqueue(frame('ses_a'));
    await waitForTest(() => retries() === 3, 'Cached session did not retry');
    expect(sources()).toBe(2);
    expect(sessionReads).toBe(2);

    controller?.enqueue(frame('ses_c'));
    await waitForTest(() => retries() === 4, 'Third session did not retry');
    expect(sources()).toBe(3);
    expect(sessionReads).toBe(3);

    controller?.enqueue(frame('ses_b'));
    await waitForTest(() => retries() === 5, 'Evicted session did not retry');
    expect(sources()).toBe(4);
    expect(sessionReads).toBe(4);

    epoch += 30_001;
    controller?.enqueue(frame('ses_c'));
    await waitForTest(() => retries() === 6, 'Expired session did not retry');
    expect(sources()).toBe(5);
    expect(sessionReads).toBe(5);
  } finally {
    feed.close();
    await native.stop(true);
  }
});

function sseStream(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

it('parses SSE frames across split CRLF, LF, lone CR, empty frames, and UTF-8 chunks', async () => {
  const encoder = new TextEncoder();
  const emoji = encoder.encode('data: é😀\n\n');
  const frames: string[] = [];
  for await (const frame of readKilo2Sse(
    sseStream([
      'a:1\r',
      '\ndata: emoji 😀\n\ndata: next\r\n\r\ndata: mixed\n\r',
      '\n\n: heartbeat\n\n\n\n',
      ...Array.from(emoji, byte => Uint8Array.of(byte)),
      'lone\r',
      'cr\n\n',
    ]),
    new AbortController().signal
  )) {
    frames.push(frame);
  }
  expect(frames).toEqual([
    'a:1\ndata: emoji 😀',
    'data: next',
    'data: mixed',
    '\n: heartbeat',
    '',
    'data: é😀',
    'lone\rcr',
  ]);
});

it('enforces the maximum frame size for completed and unterminated frames', async () => {
  const frameLimit = 4 * 1024 * 1024;
  const exact = 'x'.repeat(frameLimit);
  const frames: string[] = [];
  for await (const frame of readKilo2Sse(
    sseStream([exact.slice(0, -1024), exact.slice(-1024), '\n\n']),
    new AbortController().signal
  )) {
    frames.push(frame);
  }
  expect(frames).toEqual([exact]);

  const oversized: string[] = [];
  const readOversized = async (chunks: (string | Uint8Array)[]) => {
    for await (const frame of readKilo2Sse(sseStream(chunks), new AbortController().signal)) {
      oversized.push(frame);
    }
  };
  await rejects(readOversized([exact, 'x']), /Kilo v2 event exceeded its bounded window/);
  expect(oversized).toEqual([]);

  await rejects(readOversized([`${exact}x\n\n`]), /Kilo v2 event exceeded its bounded window/);
});

it('stops reading when aborted and cancels the reader', async () => {
  let reads = 0;
  let cancelled = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      reads += 1;
      if (reads > 20) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(reads === 1 ? 'one\n\n' : `data: ${reads}\n\n`));
    },
    cancel() {
      cancelled = true;
    },
  });
  const abort = new AbortController();
  const frames: string[] = [];
  for await (const frame of readKilo2Sse(body, abort.signal)) {
    frames.push(frame);
    abort.abort();
  }
  expect(frames).toEqual(['one']);
  expect(reads).toBeLessThan(20);
  expect(cancelled).toBe(true);

  let preAbortedReads = 0;
  let preAbortedCancelled = false;
  const preAbortedBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      preAbortedReads += 1;
      controller.enqueue(encoder.encode('never\n\n'));
    },
    cancel() {
      preAbortedCancelled = true;
    },
  });
  const preAbortedFrames: string[] = [];
  for await (const frame of readKilo2Sse(preAbortedBody, abort.signal)) {
    preAbortedFrames.push(frame);
  }
  expect(preAbortedFrames).toEqual([]);
  expect(preAbortedReads).toBe(0);
  expect(preAbortedCancelled).toBe(true);
});

it('performs linear string work when parsing many frames', async () => {
  const chunks = [
    ...Array.from({ length: 160 }, () => 'x'.repeat(400)),
    Array.from(
      { length: 160 },
      (_, index) => `data: ${String(index).padStart(4, '0')}${'x'.repeat(400)}\n\n`
    ).join(''),
  ];
  const inputLength = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const body = sseStream(chunks);
  const frames: string[] = [];

  const original = {
    replaceAll: String.prototype.replaceAll as unknown as (
      this: string,
      ...args: unknown[]
    ) => unknown,
    indexOf: String.prototype.indexOf as unknown as (this: string, ...args: unknown[]) => unknown,
    slice: String.prototype.slice as unknown as (this: string, ...args: unknown[]) => unknown,
  };
  let measuring = false;
  let work = 0;
  String.prototype.replaceAll = function (this: string, ...args: unknown[]) {
    if (measuring) work += this.length;
    return original.replaceAll.apply(this, args) as string;
  } as unknown as typeof String.prototype.replaceAll;
  String.prototype.indexOf = function (this: string, ...args: unknown[]) {
    const result = original.indexOf.apply(this, args) as number;
    if (measuring) {
      const from = typeof args[1] === 'number' ? Math.max(0, args[1]) : 0;
      work += result === -1 ? this.length - from : result - from + String(args[0]).length;
    }
    return result;
  } as unknown as typeof String.prototype.indexOf;
  String.prototype.slice = function (this: string, ...args: unknown[]) {
    const result = original.slice.apply(this, args) as string;
    if (measuring) work += result.length;
    return result;
  } as unknown as typeof String.prototype.slice;

  try {
    measuring = true;
    for await (const frame of readKilo2Sse(body, new AbortController().signal)) {
      frames.push(frame);
    }
  } finally {
    measuring = false;
    String.prototype.replaceAll =
      original.replaceAll as unknown as typeof String.prototype.replaceAll;
    String.prototype.indexOf = original.indexOf as unknown as typeof String.prototype.indexOf;
    String.prototype.slice = original.slice as unknown as typeof String.prototype.slice;
  }

  expect(frames).toHaveLength(160);
  expect(work).toBeLessThanOrEqual(inputLength * 12);
});
