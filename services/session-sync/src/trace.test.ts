import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { app } from './app';
import type { Env } from './env';
import worker from './index';
import { mintTicket } from './live/ticket';
import { NOTIFICATION_SOCKET_CONTRACT } from './notifications/protocol';
import { parseTraceContext, sanitizeTraceRequest } from './trace';
import { client, grant, newSessionID, personal, testEnv } from '../test/helpers';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const OTHER_TRACE_ID = '5bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const VALID_TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const OTHER_TRACEPARENT = `00-${OTHER_TRACE_ID}-${PARENT_ID}-01`;
const VALID_TRACESTATE = 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE';
const MALFORMED_TRACEPARENT = `ff-${TRACE_ID}-${PARENT_ID}-01`;

afterEach(() => vi.restoreAllMocks());

describe('sanitizeTraceRequest', () => {
  it('returns untraced and already-canonical requests without cloning', () => {
    const untraced = new Request('https://session-sync.test/v1/sessions', {
      headers: { 'x-test': 'untraced' },
    });
    expect(sanitizeTraceRequest(untraced)).toBe(untraced);

    const canonical = new Request('https://session-sync.test/v1/sessions', {
      headers: { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE },
    });
    expect(sanitizeTraceRequest(canonical)).toBe(canonical);

    const traceparentOnly = new Request('https://session-sync.test/v1/sessions', {
      headers: { traceparent: VALID_TRACEPARENT },
    });
    expect(sanitizeTraceRequest(traceparentOnly)).toBe(traceparentOnly);
  });

  it('drops both trace headers when traceparent is malformed', () => {
    const request = new Request('https://session-sync.test/v1/sessions', {
      headers: { traceparent: MALFORMED_TRACEPARENT, tracestate: VALID_TRACESTATE },
    });
    const sanitized = sanitizeTraceRequest(request);
    expect(sanitized).not.toBe(request);
    expect(sanitized.headers.get('traceparent')).toBeNull();
    expect(sanitized.headers.get('tracestate')).toBeNull();
    expect(parseTraceContext(sanitized.headers)).toBeUndefined();
  });

  it.each([
    ['a DEL control character', '\x7f'],
    ['a value longer than 512 bytes', `vendor=${'a'.repeat(506)}`],
  ])('drops only %s in tracestate while preserving a valid traceparent', (_label, tracestate) => {
    const request = new Request('https://session-sync.test/v1/sessions', {
      headers: { traceparent: VALID_TRACEPARENT, tracestate },
    });
    const sanitized = sanitizeTraceRequest(request);
    expect(sanitized).not.toBe(request);
    expect(sanitized.headers.get('traceparent')).toBe(VALID_TRACEPARENT);
    expect(sanitized.headers.get('tracestate')).toBeNull();
    expect(parseTraceContext(sanitized.headers)?.traceId).toBe(TRACE_ID);
  });
});

describe('trace propagation across Worker boundaries', () => {
  it('correlates structured error logs with traceId at the Worker entrypoint', async () => {
    const principal = personal(`trace-log-${crypto.randomUUID()}`);
    const namespace = testEnv.SESSION_SYNC_DO;
    const failure = vi.fn(async () => {
      throw new Error('Synthetic transport failure');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = {
      ...testEnv,
      SESSION_SYNC_METRICS: undefined,
      SESSION_SYNC_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({ getState: failure }),
      } as unknown as Env['SESSION_SYNC_DO'],
    };
    const response = await worker.fetch(
      new Request(`https://session-sync.test/v1/sessions/${newSessionID()}`, {
        headers: {
          authorization: `Bearer ${await grant(principal)}`,
          traceparent: VALID_TRACEPARENT,
          tracestate: VALID_TRACESTATE,
        },
      }),
      env,
      createExecutionContext()
    );
    expect(response.status).toBe(500);
    expect(error).toHaveBeenCalledWith(
      'session-sync request failed',
      expect.objectContaining({ path: 'GET /v1/sessions/:id', traceId: TRACE_ID })
    );
  });

  it('does not attach traceId to warning logs without a valid traceparent', async () => {
    const principal = personal(`trace-warn-${crypto.randomUUID()}`);
    const namespace = testEnv.SESSION_PRESENCE_DO;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = {
      ...testEnv,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          command: async () => {
            throw new Error('Synthetic command failure');
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    const response = await worker.fetch(
      new Request('https://session-sync.test/v1/presence/instances/host/commands', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await grant(principal)}`,
          'content-type': 'application/json',
          traceparent: MALFORMED_TRACEPARENT,
        },
        body: JSON.stringify({ type: 'create_session', commandID: 'trace-command' }),
      }),
      env,
      createExecutionContext()
    );
    expect(response.status).toBe(202);
    const entry = warn.mock.calls.find(
      ([first]) => typeof first === 'object' && first !== null && 'event' in first
    )?.[0] as Record<string, unknown> | undefined;
    expect(entry).toMatchObject({ event: 'session_sync_presence_command_failed' });
    expect(entry).not.toHaveProperty('traceId');
  });

  it('forwards valid and strips malformed trace headers across the relay DO hop', async () => {
    const principal = personal(`trace-relay-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    expect((await client(principal).register(sessionID, crypto.randomUUID())).status).toBe(201);
    const { ticket } = await mintTicket(
      new Request('https://session-sync.test/ticket', {
        headers: { authorization: `Bearer ${await grant(principal)}` },
      }),
      testEnv,
      principal,
      'session-relay',
      'viewer',
      sessionID
    );
    const namespace = testEnv.SESSION_RELAY_DO;
    const captured: Request[] = [];
    const env = {
      ...testEnv,
      SESSION_RELAY_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          fetch: async (request: Request) => {
            captured.push(request);
            return new Response('ok');
          },
        }),
      } as unknown as Env['SESSION_RELAY_DO'],
    };
    const connect = (headers: Record<string, string>) =>
      app.fetch(
        new Request(`https://session-sync.test/v1/sessions/${sessionID}/live`, {
          headers: { upgrade: 'websocket', authorization: `Bearer ${ticket}`, ...headers },
        }),
        env
      );

    const canonical = await connect({
      traceparent: VALID_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
    });
    expect(canonical.status).toBe(200);
    expect(captured.at(-1)?.headers.get('traceparent')).toBe(VALID_TRACEPARENT);
    expect(captured.at(-1)?.headers.get('tracestate')).toBe(VALID_TRACESTATE);

    const malformed = await connect({
      traceparent: MALFORMED_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
    });
    expect(malformed.status).toBe(200);
    expect(captured.at(-1)?.headers.get('traceparent')).toBeNull();
    expect(captured.at(-1)?.headers.get('tracestate')).toBeNull();
  });

  it('strips malformed tracestate across the presence DO hop', async () => {
    const principal = personal(`trace-presence-${crypto.randomUUID()}`);
    const { ticket } = await mintTicket(
      new Request('https://session-sync.test/ticket', {
        headers: { authorization: `Bearer ${await grant(principal)}` },
      }),
      testEnv,
      principal,
      'session-presence',
      'viewer'
    );
    const namespace = testEnv.SESSION_PRESENCE_DO;
    let captured: Request | undefined;
    const env = {
      ...testEnv,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          fetch: async (request: Request) => {
            captured = request;
            return new Response('ok');
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    const response = await app.fetch(
      new Request('https://session-sync.test/v1/presence?role=viewer', {
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${ticket}`,
          traceparent: VALID_TRACEPARENT,
          tracestate: '\x7f',
        },
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(captured?.headers.get('traceparent')).toBe(VALID_TRACEPARENT);
    expect(captured?.headers.get('tracestate')).toBeNull();
  });

  it('strips malformed trace headers across the notifications DO hop', async () => {
    const principal = personal(`trace-notifications-${crypto.randomUUID()}`);
    const { ticket } = await mintTicket(
      new Request('https://session-sync.test/ticket', {
        headers: { authorization: `Bearer ${await grant(principal)}` },
      }),
      testEnv,
      principal,
      NOTIFICATION_SOCKET_CONTRACT.audience,
      NOTIFICATION_SOCKET_CONTRACT.role
    );
    const namespace = testEnv.SESSION_NOTIFICATIONS_DO;
    let captured: Request | undefined;
    const env = {
      ...testEnv,
      SESSION_NOTIFICATIONS_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          fetch: async (request: Request) => {
            captured = request;
            return new Response('ok');
          },
        }),
      } as unknown as Env['SESSION_NOTIFICATIONS_DO'],
    };
    const response = await app.fetch(
      new Request('https://session-sync.test/v1/notifications', {
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${ticket}`,
          traceparent: MALFORMED_TRACEPARENT,
          tracestate: VALID_TRACESTATE,
        },
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(captured?.headers.get('traceparent')).toBeNull();
    expect(captured?.headers.get('tracestate')).toBeNull();
  });
});

describe('trace propagation across live Durable Object RPC hops', () => {
  const cases: Array<{
    label: string;
    headers: Record<string, string>;
    expected: { traceparent: string; tracestate?: string; traceId: string } | undefined;
  }> = [
    {
      label: 'valid traceparent and tracestate',
      headers: { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE },
      expected: { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE, traceId: TRACE_ID },
    },
    {
      label: 'valid traceparent with malformed tracestate',
      headers: { traceparent: VALID_TRACEPARENT, tracestate: '\x7f' },
      expected: { traceparent: VALID_TRACEPARENT, traceId: TRACE_ID },
    },
    {
      label: 'malformed traceparent with valid tracestate',
      headers: { traceparent: MALFORMED_TRACEPARENT, tracestate: VALID_TRACESTATE },
      expected: undefined,
    },
    {
      label: 'untraced request',
      headers: {},
      expected: undefined,
    },
  ];

  function expectForwardedTrace(
    calls: unknown[][],
    expected: { traceparent: string; tracestate?: string; traceId: string } | undefined
  ) {
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([expect.any(Object), ...(expected === undefined ? [] : [expected])]);
  }

  it('forwards trace context from command submission to authorizeLive and relay.command', async () => {
    for (const testCase of cases) {
      const principal = personal(`trace-rpc-command-${crypto.randomUUID()}`);
      const authorize: unknown[][] = [];
      const command: unknown[][] = [];
      const env = {
        ...testEnv,
        SESSION_SYNC_DO: {
          idFromName: testEnv.SESSION_SYNC_DO.idFromName.bind(testEnv.SESSION_SYNC_DO),
          get: () => ({
            authorizeLive: async (...args: unknown[]) => {
              authorize.push(args);
              return { ok: true, value: { role: 'owner' } };
            },
          }),
        } as unknown as Env['SESSION_SYNC_DO'],
        SESSION_RELAY_DO: {
          idFromName: testEnv.SESSION_RELAY_DO.idFromName.bind(testEnv.SESSION_RELAY_DO),
          get: () => ({
            command: async (...args: unknown[]) => {
              command.push(args);
              return Response.json({ commandID: 'command', status: 'accepted' });
            },
          }),
        } as unknown as Env['SESSION_RELAY_DO'],
      };
      const response = await app.fetch(
        new Request(`https://session-sync.test/v1/sessions/${newSessionID()}/commands`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await grant(principal)}`,
            'content-type': 'application/json',
            ...testCase.headers,
          },
          body: JSON.stringify({ type: 'create_session', commandID: crypto.randomUUID() }),
        }),
        env
      );
      expect(response.status, testCase.label).toBe(200);
      expectForwardedTrace(authorize, testCase.expected);
      expectForwardedTrace(command, testCase.expected);
    }
  });

  it('forwards trace context from command status to authorizeLive and relay.commandStatus', async () => {
    for (const testCase of cases) {
      const principal = personal(`trace-rpc-status-${crypto.randomUUID()}`);
      const authorize: unknown[][] = [];
      const commandStatus: unknown[][] = [];
      const env = {
        ...testEnv,
        SESSION_SYNC_DO: {
          idFromName: testEnv.SESSION_SYNC_DO.idFromName.bind(testEnv.SESSION_SYNC_DO),
          get: () => ({
            authorizeLive: async (...args: unknown[]) => {
              authorize.push(args);
              return { ok: true, value: { role: 'owner' } };
            },
          }),
        } as unknown as Env['SESSION_SYNC_DO'],
        SESSION_RELAY_DO: {
          idFromName: testEnv.SESSION_RELAY_DO.idFromName.bind(testEnv.SESSION_RELAY_DO),
          get: () => ({
            commandStatus: async (...args: unknown[]) => {
              commandStatus.push(args);
              return Response.json({ commandID: 'command', status: 'accepted' });
            },
          }),
        } as unknown as Env['SESSION_RELAY_DO'],
      };
      const response = await app.fetch(
        new Request(
          `https://session-sync.test/v1/sessions/${newSessionID()}/commands/${crypto.randomUUID()}`,
          {
            headers: {
              authorization: `Bearer ${await grant(principal)}`,
              ...testCase.headers,
            },
          }
        ),
        env
      );
      expect(response.status, testCase.label).toBe(200);
      expectForwardedTrace(authorize, testCase.expected);
      expectForwardedTrace(commandStatus, testCase.expected);
    }
  });

  it('forwards trace context from the live socket route to authorizeLive', async () => {
    for (const testCase of cases) {
      const principal = personal(`trace-rpc-live-${crypto.randomUUID()}`);
      const sessionID = newSessionID();
      const { ticket } = await mintTicket(
        new Request('https://session-sync.test/ticket', {
          headers: { authorization: `Bearer ${await grant(principal)}` },
        }),
        testEnv,
        principal,
        'session-relay',
        'viewer',
        sessionID
      );
      const authorize: unknown[][] = [];
      const env = {
        ...testEnv,
        SESSION_SYNC_DO: {
          idFromName: testEnv.SESSION_SYNC_DO.idFromName.bind(testEnv.SESSION_SYNC_DO),
          get: () => ({
            authorizeLive: async (...args: unknown[]) => {
              authorize.push(args);
              return { ok: true, value: { role: 'owner' } };
            },
          }),
        } as unknown as Env['SESSION_SYNC_DO'],
        SESSION_RELAY_DO: {
          idFromName: testEnv.SESSION_RELAY_DO.idFromName.bind(testEnv.SESSION_RELAY_DO),
          get: () => ({ fetch: async () => new Response('ok') }),
        } as unknown as Env['SESSION_RELAY_DO'],
      };
      const response = await app.fetch(
        new Request(`https://session-sync.test/v1/sessions/${sessionID}/live`, {
          headers: {
            upgrade: 'websocket',
            authorization: `Bearer ${ticket}`,
            ...testCase.headers,
          },
        }),
        env
      );
      expect(response.status, testCase.label).toBe(200);
      expectForwardedTrace(authorize, testCase.expected);
    }
  });

  it('forwards trace context from presence commands to presence.command', async () => {
    for (const testCase of cases) {
      const principal = personal(`trace-rpc-presence-${crypto.randomUUID()}`);
      const command: unknown[][] = [];
      const env = {
        ...testEnv,
        SESSION_PRESENCE_DO: {
          idFromName: testEnv.SESSION_PRESENCE_DO.idFromName.bind(testEnv.SESSION_PRESENCE_DO),
          get: () => ({
            command: async (...args: unknown[]) => {
              command.push(args);
              return Response.json({ commandID: 'command', status: 'accepted' });
            },
          }),
        } as unknown as Env['SESSION_PRESENCE_DO'],
      };
      const response = await app.fetch(
        new Request('https://session-sync.test/v1/presence/instances/host/commands', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await grant(principal)}`,
            'content-type': 'application/json',
            ...testCase.headers,
          },
          body: JSON.stringify({ type: 'create_session', commandID: crypto.randomUUID() }),
        }),
        env
      );
      expect(response.status, testCase.label).toBe(200);
      expectForwardedTrace(command, testCase.expected);
    }
  });

  it('forwards trace context from session listing to both list RPCs', async () => {
    for (const testCase of cases) {
      const principal = personal(`trace-rpc-list-${crypto.randomUUID()}`);
      const tenantList: unknown[][] = [];
      const presenceList: unknown[][] = [];
      const env = {
        ...testEnv,
        SESSION_SYNC_TENANT_DO: {
          idFromName: testEnv.SESSION_SYNC_TENANT_DO.idFromName.bind(
            testEnv.SESSION_SYNC_TENANT_DO
          ),
          get: () => ({
            listCreatedSessions: async (...args: unknown[]) => {
              tenantList.push(args);
              return { ok: true, value: { items: [], next: null } };
            },
          }),
        } as unknown as Env['SESSION_SYNC_TENANT_DO'],
        SESSION_PRESENCE_DO: {
          idFromName: testEnv.SESSION_PRESENCE_DO.idFromName.bind(testEnv.SESSION_PRESENCE_DO),
          get: () => ({
            list: async (...args: unknown[]) => {
              presenceList.push(args);
              return [];
            },
          }),
        } as unknown as Env['SESSION_PRESENCE_DO'],
      };
      const response = await app.fetch(
        new Request('https://session-sync.test/v1/sessions', {
          headers: {
            authorization: `Bearer ${await grant(principal)}`,
            ...testCase.headers,
          },
        }),
        env
      );
      expect(response.status, testCase.label).toBe(200);
      expectForwardedTrace(tenantList, testCase.expected);
      expectForwardedTrace(presenceList, testCase.expected);
    }
  });

  it('round-trips traced live and presence requests through real Durable Object bindings', async () => {
    const principal = personal(`trace-rpc-real-${crypto.randomUUID()}`);
    const api = client(principal);
    const sessionID = newSessionID();
    expect((await api.register(sessionID, crypto.randomUUID())).status).toBe(201);
    const headers = {
      authorization: `Bearer ${await grant(principal)}`,
      traceparent: VALID_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
    };

    const listed = await app.fetch(
      new Request('https://session-sync.test/v1/sessions', { headers }),
      testEnv
    );
    expect(listed.status).toBe(200);

    const presence = await app.fetch(
      new Request('https://session-sync.test/v1/presence/instances/offline-host/commands', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'create_session', commandID: crypto.randomUUID() }),
      }),
      testEnv
    );
    expect(presence.status).toBe(409);

    const commandID = crypto.randomUUID();
    const command = await app.fetch(
      new Request(`https://session-sync.test/v1/sessions/${sessionID}/commands`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'commands', type: 'create_session', commandID }),
      }),
      testEnv
    );
    expect(command.status).toBe(200);
    const status = await app.fetch(
      new Request(`https://session-sync.test/v1/sessions/${sessionID}/commands/${commandID}`, {
        headers,
      }),
      testEnv
    );
    expect(status.status).toBe(200);
  });
});

describe('trace metric cardinality', () => {
  it('keeps trace ids out of Analytics Engine indexes and blobs', async () => {
    const writeDataPoint = vi.fn();
    const ctx = createExecutionContext();
    const env = { ...testEnv, SESSION_SYNC_METRICS: { writeDataPoint } };
    for (const traceparent of [VALID_TRACEPARENT, OTHER_TRACEPARENT]) {
      const response = await worker.fetch(
        new Request('https://session-sync.test/v1/sessions/ses_metrics', {
          headers: { traceparent, tracestate: VALID_TRACESTATE },
        }),
        env,
        ctx
      );
      expect(response.status).toBe(401);
      await response.text();
    }
    await waitOnExecutionContext(ctx);
    expect(writeDataPoint).toHaveBeenCalledTimes(2);
    for (const [point] of writeDataPoint.mock.calls) {
      expect(point.indexes).toEqual(['GET /v1/sessions/:id']);
      expect(point.blobs).toEqual(['GET /v1/sessions/:id', '401', 'unauthenticated', 'unknown']);
    }
    const serialized = JSON.stringify(writeDataPoint.mock.calls);
    expect(serialized).not.toContain(TRACE_ID);
    expect(serialized).not.toContain(OTHER_TRACE_ID);
  });
});
