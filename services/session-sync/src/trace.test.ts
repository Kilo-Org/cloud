import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { app } from './app';
import type { Env } from './env';
import worker from './index';
import { mintTicket } from './live/ticket';
import { NOTIFICATION_SOCKET_CONTRACT } from './notifications/protocol';
import { parseTraceContext, sanitizeTraceRequest } from './trace';
import { getSessionSyncDOStub } from './dos/SessionSyncDO';
import { getRelayStub } from './dos/SessionRelayDO';
import { getPresenceStub } from './dos/SessionPresenceDO';
import { getTenantStub } from './dos/SessionSyncTenantDO';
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

describe('trace propagation across SessionSyncDO RPC hops', () => {
  it('passes validated trace metadata separately for an authenticated read', async () => {
    const principal = personal(`trace-rpc-read-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const namespace = testEnv.SESSION_SYNC_DO;
    const calls: unknown[][] = [];
    const env = {
      ...testEnv,
      SESSION_SYNC_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          getState: async (...args: unknown[]) => {
            calls.push(args);
            return { ok: false, error: { code: 'session_not_found', message: 'missing' } };
          },
        }),
      } as unknown as Env['SESSION_SYNC_DO'],
    };
    const send = async (headers: Record<string, string>) =>
      app.fetch(
        new Request(`https://session-sync.test/v1/sessions/${sessionID}`, {
          headers: { authorization: `Bearer ${await grant(principal)}`, ...headers },
        }),
        env
      );

    expect(
      (await send({ traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE })).status
    ).toBe(404);
    expect(calls.at(-1)).toHaveLength(2);
    expect(calls.at(-1)?.[0]).toEqual({ principal, sessionID });
    expect(calls.at(-1)?.[1]).toEqual({
      traceparent: VALID_TRACEPARENT,
      tracestate: VALID_TRACESTATE,
    });

    expect((await send({ traceparent: VALID_TRACEPARENT, tracestate: '\x7f' })).status).toBe(404);
    expect(calls.at(-1)?.[1]).toEqual({ traceparent: VALID_TRACEPARENT });

    expect((await send({ traceparent: MALFORMED_TRACEPARENT })).status).toBe(404);
    expect(calls.at(-1)?.[1]).toBeUndefined();

    expect((await send({})).status).toBe(404);
    expect(calls.at(-1)?.[1]).toBeUndefined();
    for (const args of calls) {
      expect(Object.keys(args[0] as Record<string, unknown>).sort()).toEqual([
        'principal',
        'sessionID',
      ]);
      expect(JSON.stringify(args[0])).not.toContain(TRACE_ID);
    }
  });

  it('passes trace metadata on every idempotent batch retry', async () => {
    const principal = personal(`trace-rpc-retry-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const namespace = testEnv.SESSION_SYNC_DO;
    const calls: unknown[][] = [];
    let attempts = 0;
    const env = {
      ...testEnv,
      SESSION_SYNC_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          applyBatch: async (...args: unknown[]) => {
            calls.push(args);
            attempts++;
            if (attempts === 1) throw new Error('Network connection lost.');
            return { ok: false, error: { code: 'session_not_found', message: 'missing' } };
          },
        }),
      } as unknown as Env['SESSION_SYNC_DO'],
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const response = await app.fetch(
        new Request(`https://session-sync.test/v1/sessions/${sessionID}/batches`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await grant(principal)}`,
            'content-type': 'application/json',
            traceparent: VALID_TRACEPARENT,
            tracestate: VALID_TRACESTATE,
          },
          body: '{"synthetic":true}',
        }),
        env
      );
      expect(response.status).toBe(404);
      expect(attempts).toBe(2);
      expect(calls).toHaveLength(2);
      for (const args of calls) {
        expect(args).toHaveLength(3);
        expect(args[2]).toEqual({
          traceparent: VALID_TRACEPARENT,
          tracestate: VALID_TRACESTATE,
        });
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe('trace propagation across live RPC hops', () => {
  it('forwards validated trace metadata across relay, presence, and tenant RPCs', async () => {
    const principal = personal(`trace-live-rpc-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const authorizeCalls: unknown[][] = [];
    const revalidateCalls: unknown[][] = [];
    const commandCalls: unknown[][] = [];
    const statusCalls: unknown[][] = [];
    const presenceCommandCalls: unknown[][] = [];
    const presenceListCalls: unknown[][] = [];
    const tenantListCalls: unknown[][] = [];
    const sessionNamespace = testEnv.SESSION_SYNC_DO;
    const relayNamespace = testEnv.SESSION_RELAY_DO;
    const presenceNamespace = testEnv.SESSION_PRESENCE_DO;
    const tenantNamespace = testEnv.SESSION_SYNC_TENANT_DO;
    const env = {
      ...testEnv,
      SESSION_SYNC_DO: {
        idFromName: sessionNamespace.idFromName.bind(sessionNamespace),
        get: () => ({
          authorizeLive: async (...args: unknown[]) => {
            authorizeCalls.push(args);
            return { ok: true, value: { role: 'owner' } };
          },
          revalidateLive: async (...args: unknown[]) => {
            revalidateCalls.push(args);
            return { ok: true, value: { role: 'owner' } };
          },
        }),
      } as unknown as Env['SESSION_SYNC_DO'],
      SESSION_RELAY_DO: {
        idFromName: relayNamespace.idFromName.bind(relayNamespace),
        get: () => ({
          command: async (...args: unknown[]) => {
            commandCalls.push(args);
            return Response.json({ commandID: 'cmd', status: 'queued' });
          },
          commandStatus: async (...args: unknown[]) => {
            statusCalls.push(args);
            return Response.json({ commandID: 'cmd', status: 'queued' });
          },
        }),
      } as unknown as Env['SESSION_RELAY_DO'],
      SESSION_PRESENCE_DO: {
        idFromName: presenceNamespace.idFromName.bind(presenceNamespace),
        get: () => ({
          command: async (...args: unknown[]) => {
            presenceCommandCalls.push(args);
            return Response.json({ status: 'queued' });
          },
          list: async (...args: unknown[]) => {
            presenceListCalls.push(args);
            return [];
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
      SESSION_SYNC_TENANT_DO: {
        idFromName: tenantNamespace.idFromName.bind(tenantNamespace),
        get: () => ({
          listCreatedSessions: async (...args: unknown[]) => {
            tenantListCalls.push(args);
            return { ok: true, value: { items: [], next: null } };
          },
        }),
      } as unknown as Env['SESSION_SYNC_TENANT_DO'],
    };
    const authorization = `Bearer ${await grant(principal)}`;
    const metadata = { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE };
    const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
      app.fetch(
        new Request(`https://session-sync.test${path}`, {
          method,
          headers: {
            authorization,
            'content-type': 'application/json',
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env
      );

    const command = await send('POST', `/v1/sessions/${sessionID}/commands`, metadata, {
      type: 'create_session',
      commandID: 'cmd',
      body: null,
    });
    expect(command.status).toBe(200);
    expect(authorizeCalls.at(-1)?.[1]).toEqual(metadata);
    expect(commandCalls.at(-1)?.[1]).toEqual(metadata);

    const status = await send('GET', `/v1/sessions/${sessionID}/commands/cmd`, metadata);
    expect(status.status).toBe(200);
    expect(revalidateCalls.at(-1)?.[1]).toEqual(metadata);
    expect(statusCalls.at(-1)?.[1]).toEqual(metadata);

    const presenceCommand = await send('POST', '/v1/presence/instances/host-1/commands', metadata, {
      type: 'create_session',
      commandID: 'cmd-1',
      instanceID: 'host-1',
    });
    expect(presenceCommand.status).toBe(200);
    expect(presenceCommandCalls.at(-1)?.[1]).toEqual(metadata);

    const list = await send('GET', '/v1/sessions', metadata);
    expect(list.status).toBe(200);
    expect(tenantListCalls.at(-1)?.[1]).toEqual(metadata);
    expect(presenceListCalls.at(-1)?.[1]).toEqual(metadata);

    const malformed = await send(
      'POST',
      `/v1/sessions/${sessionID}/commands`,
      { traceparent: MALFORMED_TRACEPARENT, tracestate: VALID_TRACESTATE },
      { type: 'create_session', commandID: 'cmd', body: null }
    );
    expect(malformed.status).toBe(200);
    expect(commandCalls.at(-1)?.[1]).toBeUndefined();

    const badTracestate = await send(
      'POST',
      `/v1/sessions/${sessionID}/commands`,
      { traceparent: VALID_TRACEPARENT, tracestate: '\x7f' },
      { type: 'create_session', commandID: 'cmd', body: null }
    );
    expect(badTracestate.status).toBe(200);
    expect(commandCalls.at(-1)?.[1]).toEqual({ traceparent: VALID_TRACEPARENT });
  });
});

describe('Durable Object RPC span records across route objects', () => {
  it('revalidates carriers and emits bounded route object RPC spans', async () => {
    const principal = personal(`trace-route-object-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const spans = () =>
      log.mock.calls
        .map(args => args[0])
        .filter(
          (entry): entry is Record<string, unknown> =>
            typeof entry === 'object' &&
            entry !== null &&
            (entry as Record<string, unknown>).event === 'session_sync_do_rpc_span'
        );
    try {
      const relay = getRelayStub(testEnv, principal.tenant, sessionID);
      await runInDurableObject(relay, async instance => {
        const response = await instance.command(
          { ticket: 'invalid-ticket', command: {} },
          { traceparent: OTHER_TRACEPARENT, tracestate: '\x7f' }
        );
        expect(response.status).toBe(403);
        expect(spans()).toHaveLength(1);
        expect(spans()[0]).toMatchObject({
          event: 'session_sync_do_rpc_span',
          operation: 'command',
          traceId: OTHER_TRACE_ID,
          parentSpanId: PARENT_ID,
          outcome: 'http_403',
        });
        expect(spans()[0]?.spanId).toMatch(/^[0-9a-f]{16}$/);
        expect(spans()[0]?.spanId).not.toBe(PARENT_ID);

        await instance.command(
          { ticket: 'invalid-ticket', command: {} },
          { traceparent: MALFORMED_TRACEPARENT }
        );
        expect(spans()).toHaveLength(1);
      });

      const presence = getPresenceStub(testEnv, principal.userID);
      await runInDurableObject(presence, async instance => {
        const before = spans().length;
        const response = await instance.command(
          { ticket: 'invalid-ticket', command: {} },
          { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE }
        );
        expect(response.status).toBe(403);
        expect(spans()).toHaveLength(before + 1);
        expect(spans().at(-1)).toMatchObject({
          operation: 'command',
          traceId: TRACE_ID,
          parentSpanId: PARENT_ID,
          outcome: 'http_403',
        });
      });

      const tenant = getTenantStub(testEnv, principal.tenant);
      await runInDurableObject(tenant, async instance => {
        const before = spans().length;
        const result = await instance.listCreatedSessions(
          { tenant: principal.tenant, limit: 10 },
          { traceparent: OTHER_TRACEPARENT, tracestate: VALID_TRACESTATE }
        );
        expect(result).toMatchObject({ ok: true, value: { items: [], next: null } });
        expect(spans()).toHaveLength(before + 1);
        expect(spans().at(-1)).toMatchObject({
          operation: 'listCreatedSessions',
          traceId: OTHER_TRACE_ID,
          parentSpanId: PARENT_ID,
          outcome: 'ok',
        });

        await instance.listCreatedSessions(
          { tenant: principal.tenant, limit: 10 },
          { traceparent: VALID_TRACEPARENT, tracestate: '\x7f' }
        );
        expect(spans()).toHaveLength(before + 2);
        expect(spans().at(-1)).toMatchObject({
          traceId: TRACE_ID,
          parentSpanId: PARENT_ID,
        });
      });

      const serialized = JSON.stringify(spans());
      expect(serialized).not.toContain(principal.userID);
      expect(serialized).not.toContain(sessionID);
      expect(serialized).not.toContain('tracestate');
      expect(serialized).not.toContain('invalid-ticket');
    } finally {
      log.mockRestore();
    }
  });
});

describe('SessionSyncDO RPC span records', () => {
  it('emits a bounded span and validates metadata at the object boundary', async () => {
    const principal = personal(`trace-do-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runInDurableObject(stub, async instance => {
        const input = { principal, sessionID };
        const result = await instance.getState(input, {
          traceparent: OTHER_TRACEPARENT,
          tracestate: '\x7f',
        });
        expect(result).toMatchObject({ ok: false, error: { code: 'session_not_found' } });

        const spans = log.mock.calls
          .map(args => args[0])
          .filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === 'object' &&
              entry !== null &&
              (entry as Record<string, unknown>).event === 'session_sync_do_rpc_span'
          );
        expect(spans).toHaveLength(1);
        const span = spans[0]!;
        expect(span).toMatchObject({
          event: 'session_sync_do_rpc_span',
          operation: 'getState',
          traceId: OTHER_TRACE_ID,
          parentSpanId: PARENT_ID,
          outcome: 'session_not_found',
        });
        expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
        expect(span.spanId).not.toBe(PARENT_ID);
        expect(typeof span.durationMs).toBe('number');
        const serialized = JSON.stringify(spans);
        expect(serialized).not.toContain(TRACE_ID);
        expect(serialized).not.toContain(principal.userID);
        expect(serialized).not.toContain(sessionID);
        expect(serialized).not.toContain('tracestate');

        await instance.getState(input);
        await instance.getState(input, { traceparent: MALFORMED_TRACEPARENT });
        expect(
          log.mock.calls.filter(
            ([entry]) =>
              typeof entry === 'object' &&
              entry !== null &&
              (entry as Record<string, unknown>).event === 'session_sync_do_rpc_span'
          )
        ).toHaveLength(1);
      });
    } finally {
      log.mockRestore();
    }
  });

  it('attributes thrown failures without their messages and rethrows them', async () => {
    const principal = personal(`trace-do-throw-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runInDurableObject(stub, async instance => {
        (instance as unknown as { dataRateLimit: unknown }).dataRateLimit = {
          admit: () => {
            throw new Error('sensitive credential and tenant detail');
          },
        };
        await expect(
          instance.getState(
            { principal, sessionID },
            { traceparent: VALID_TRACEPARENT, tracestate: VALID_TRACESTATE }
          )
        ).rejects.toThrow('sensitive credential and tenant detail');
        const spans = log.mock.calls
          .map(args => args[0])
          .filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === 'object' &&
              entry !== null &&
              (entry as Record<string, unknown>).event === 'session_sync_do_rpc_span'
          );
        expect(spans).toHaveLength(1);
        expect(spans[0]).toMatchObject({
          operation: 'getState',
          traceId: TRACE_ID,
          parentSpanId: PARENT_ID,
          outcome: 'error',
        });
        const serialized = JSON.stringify(spans);
        expect(serialized).not.toContain('sensitive credential');
        expect(serialized).not.toContain(principal.userID);
        expect(serialized).not.toContain(sessionID);
      });
    } finally {
      log.mockRestore();
    }
  });

  it('keeps concurrent invocation trace identities isolated', async () => {
    const principal = personal(`trace-do-concurrent-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const otherParent = '11f067aa0ba902b7';
    const otherTraceparent = `00-${OTHER_TRACE_ID}-${otherParent}-01`;
    try {
      await runInDurableObject(stub, async instance => {
        const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        let calls = 0;
        (instance as unknown as { dataRateLimit: unknown }).dataRateLimit = {
          admit: async () => {
            const index = calls++;
            await gates[index]!.promise;
            return { ok: true, value: null };
          },
        };
        const input = { principal, sessionID };
        const first = instance.getState(input, { traceparent: VALID_TRACEPARENT });
        const second = instance.getState(input, { traceparent: otherTraceparent });
        gates[1]!.resolve();
        await second;
        gates[0]!.resolve();
        await first;
        const spans = log.mock.calls
          .map(args => args[0])
          .filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === 'object' &&
              entry !== null &&
              (entry as Record<string, unknown>).event === 'session_sync_do_rpc_span'
          );
        expect(spans).toHaveLength(2);
        const byTrace = new Map(spans.map(span => [span.traceId, span]));
        expect(byTrace.get(TRACE_ID)).toMatchObject({ traceId: TRACE_ID, parentSpanId: PARENT_ID });
        expect(byTrace.get(OTHER_TRACE_ID)).toMatchObject({
          traceId: OTHER_TRACE_ID,
          parentSpanId: otherParent,
        });
        expect(byTrace.get(TRACE_ID)?.spanId).not.toBe(PARENT_ID);
        expect(byTrace.get(OTHER_TRACE_ID)?.spanId).not.toBe(otherParent);
        expect(byTrace.get(TRACE_ID)?.spanId).not.toBe(byTrace.get(OTHER_TRACE_ID)?.spanId);
      });
    } finally {
      log.mockRestore();
    }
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
