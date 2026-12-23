import { runInDurableObject } from 'cloudflare:test';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as auth from '../auth';
import type { Env } from '../env';
import { forwardLiveTicket, ticketSchema, type LiveTicket } from '../live/ticket';
import { NOTIFICATION_SOCKET_CONTRACT } from '../notifications/protocol';
import type { Principal } from '../protocol';
import { personal, testEnv } from '../../test/helpers';
import { sessionSyncTestSecrets } from '../../test/sts-secrets';
import { getSessionNotificationsDOStub, SessionNotificationsDO } from './SessionNotificationsDO';
import { getPresenceStub, SessionPresenceDO } from './SessionPresenceDO';
import { getRelayStub, SessionRelayDO } from './SessionRelayDO';

const KINDS = ['relay', 'presence', 'notifications'] as const;
type Kind = (typeof KINDS)[number];
const SID = '11111111-1111-4111-8111-111111111111';
const OPAQUE = 'A'.repeat(43);
const RECOVERED_OPAQUE = 'B'.repeat(43);

type LiveDo = {
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void>;
};

type ScenarioOptions = {
  kind: Kind;
  mode: 'legacy' | 'uts';
  initialExp: number;
  principal: Principal;
  sessionID?: string;
  env?: Env;
};

type ScenarioContext = {
  kind: Kind;
  restored: LiveDo;
  state: DurableObjectState;
  socket: WebSocket;
  principal: Principal;
  sessionID?: string;
  initialExp: number;
};

type SpyLike = { mock: { calls: unknown[][] } };

afterEach(() => {
  vi.restoreAllMocks();
});

function identity(kind: Kind, scenario: string): { principal: Principal; sessionID?: string } {
  return {
    principal: personal(`usr-${kind}-${scenario}`),
    sessionID: kind === 'relay' ? `ses_${kind}_${scenario}` : undefined,
  };
}

function audienceFor(kind: Kind) {
  if (kind === 'relay') return 'session-relay';
  if (kind === 'presence') return 'session-presence';
  return NOTIFICATION_SOCKET_CONTRACT.audience;
}

function roleFor(kind: Kind) {
  return kind === 'notifications' ? NOTIFICATION_SOCKET_CONTRACT.role : 'viewer';
}

function ticketClaimsFor(
  kind: Kind,
  principal: Principal,
  sessionID: string | undefined,
  exp: number,
  sid?: string
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: 1,
    aud: audienceFor(kind),
    env: testEnv.ENVIRONMENT,
    tenant: principal.tenant,
    ...(sessionID === undefined ? {} : { sessionID }),
    ...(sid === undefined ? {} : { sid }),
    userID: principal.userID,
    role: roleFor(kind),
    iat: now,
    exp,
  };
}

async function legacyToken(
  kind: Kind,
  principal: Principal,
  sessionID: string | undefined,
  exp: number
): Promise<string> {
  return new SignJWT(ticketClaimsFor(kind, principal, sessionID, exp))
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .sign(new TextEncoder().encode(sessionSyncTestSecrets.SESSION_SYNC_SECRET));
}

async function socketRequest(
  kind: Kind,
  mode: 'legacy' | 'uts',
  principal: Principal,
  sessionID: string | undefined,
  exp: number
): Promise<Request> {
  if (mode === 'legacy') {
    const token = await legacyToken(kind, principal, sessionID, exp);
    return new Request('https://live.test/', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    });
  }
  const ticket = ticketSchema.parse(ticketClaimsFor(kind, principal, sessionID, exp, SID));
  return forwardLiveTicket(
    new Request('https://live.test/', { headers: { upgrade: 'websocket' } }),
    testEnv,
    ticket
  );
}

async function construct<T>(state: DurableObjectState, create: () => T): Promise<T> {
  const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
  try {
    const instance = create();
    const initialization = initialize.mock.results.at(-1);
    if (initialization?.type !== 'return') {
      throw new Error('Durable Object initialization was not captured');
    }
    await initialization.value;
    return instance;
  } finally {
    initialize.mockRestore();
  }
}

function onlySocket(state: DurableObjectState): WebSocket {
  const sockets = state.getWebSockets();
  if (sockets.length !== 1) {
    throw new Error(`Expected one accepted socket, found ${sockets.length}`);
  }
  return sockets[0]!;
}

async function withDrainedWaitUntil<T>(
  state: DurableObjectState,
  run: () => Promise<T>
): Promise<T> {
  const waits: Promise<unknown>[] = [];
  const originalWaitUntil = state.waitUntil;
  state.waitUntil = promise => {
    waits.push(promise);
    originalWaitUntil.call(state, promise);
  };
  try {
    return await run();
  } finally {
    state.waitUntil = originalWaitUntil;
    await Promise.allSettled(waits);
  }
}

function acceptedClient(response: Response): WebSocket {
  expect(response.status).toBe(101);
  const client = response.webSocket;
  if (!client) throw new Error('Missing accepted client socket');
  client.accept();
  client.addEventListener('message', () => undefined);
  client.addEventListener('close', () => undefined);
  return client;
}

function closeClient(client: WebSocket): void {
  if (client.readyState < WebSocket.CLOSING) client.close(1000, 'Test finished');
}

async function runScenario<T>(
  options: ScenarioOptions,
  callback: (context: ScenarioContext) => Promise<T>
): Promise<T> {
  const { kind, mode, initialExp, principal, sessionID } = options;
  const env = options.env ?? testEnv;
  const request = await socketRequest(kind, mode, principal, sessionID, initialExp);
  const createContext = (
    restored: LiveDo,
    state: DurableObjectState,
    socket: WebSocket
  ): ScenarioContext => ({ kind, restored, state, socket, principal, sessionID, initialExp });

  if (kind === 'relay') {
    if (!sessionID) throw new Error('Relay sockets require a session ID');
    const stub = getRelayStub(testEnv, principal.tenant, sessionID);
    const client = acceptedClient(await stub.fetch(request));
    try {
      return await runInDurableObject(stub, async (_instance, state) => {
        const restored = await construct(state, () => new SessionRelayDO(state, env));
        return withDrainedWaitUntil(state, () =>
          callback(createContext(restored, state, onlySocket(state)))
        );
      });
    } finally {
      closeClient(client);
    }
  }

  if (kind === 'presence') {
    const stub = getPresenceStub(testEnv, principal.userID);
    const client = acceptedClient(await stub.fetch(request));
    try {
      return await runInDurableObject(stub, async (_instance, state) => {
        const restored = await construct(state, () => new SessionPresenceDO(state, env));
        return withDrainedWaitUntil(state, () =>
          callback(createContext(restored, state, onlySocket(state)))
        );
      });
    } finally {
      closeClient(client);
    }
  }

  const stub = getSessionNotificationsDOStub(testEnv, principal.userID);
  const client = acceptedClient(await stub.fetch(request));
  try {
    return await runInDurableObject(stub, async (_instance, state) => {
      const restored = await construct(state, () => new SessionNotificationsDO(state, env));
      return withDrainedWaitUntil(state, () =>
        callback(createContext(restored, state, onlySocket(state)))
      );
    });
  } finally {
    closeClient(client);
  }
}

function observeSocket(socket: WebSocket) {
  const send = vi.spyOn(socket, 'send').mockImplementation(() => undefined);
  const close = vi.spyOn(socket, 'close').mockImplementation(() => undefined);
  return { send, close };
}

function attachmentTicket(ws: WebSocket): LiveTicket {
  const attachment = ws.deserializeAttachment() as { ticket?: unknown } | undefined;
  const ticket = ticketSchema.safeParse(attachment?.ticket);
  if (!ticket.success) throw new Error('Missing or invalid socket ticket attachment');
  return ticket.data;
}

function sentFrames(send: SpyLike): Array<Record<string, unknown>> {
  return send.mock.calls.flatMap(([raw]) => {
    if (typeof raw !== 'string') return [];
    return [JSON.parse(raw) as Record<string, unknown>];
  });
}

function closeCalls(close: SpyLike): Array<{ code: unknown; reason: unknown }> {
  return close.mock.calls.map(([code, reason]) => ({ code, reason }));
}

function expectRetryableError(send: SpyLike): void {
  expect(sentFrames(send).at(-1)).toMatchObject({
    type: 'error',
    body: {
      code: 'auth_unavailable',
      retryable: true,
      message: 'Authentication is temporarily unavailable',
    },
  });
}

function redeemedResult(
  principal: Principal,
  audience: string,
  purpose: string,
  resource: string | null
): Record<string, unknown> {
  return {
    status: 'redeemed',
    redemption: {
      sub: principal.userID,
      sid: SID,
      client_id: 'kilo-cli',
      purpose,
      audience,
      ...(resource === null ? {} : { resource }),
    },
  };
}

describe('live socket reauthorization resilience', () => {
  it.each(KINDS)(
    'keeps a %s socket alive across retryable UTS redemption outages and recovers',
    async kind => {
      const { principal, sessionID } = identity(kind, 'uts-redemption-outage');
      const now = Math.floor(Date.now() / 1000);
      const initialExp = now + 60;
      const steps: Array<'unavailable' | 'timeout' | 'crash' | 'redeemed'> = [
        'unavailable',
        'timeout',
        'crash',
        'redeemed',
      ];
      const redeemer: NonNullable<Env['UTS_TICKETS']> = {
        async redeem(_ticket, audience, purpose, resource) {
          const step = steps.shift();
          if (step === 'unavailable') return { status: 'unavailable' };
          if (step === 'timeout') {
            throw new DOMException('Injected UTS redemption timeout', 'TimeoutError');
          }
          if (step === 'crash') throw new Error('Injected UTS redemption crash');
          if (step !== 'redeemed') throw new Error('Unexpected redemption step');
          return redeemedResult(principal, audience, purpose, resource);
        },
      };
      const authorize = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
      const env: Env = { ...testEnv, UTS_TICKETS: redeemer };

      await runScenario(
        { kind, mode: 'uts', initialExp, principal, sessionID, env },
        async ({ restored, state, socket }) => {
          const { send, close } = observeSocket(socket);
          expect(attachmentTicket(socket).exp).toBe(initialExp);

          for (let attempt = 0; attempt < 3; attempt++) {
            await restored.webSocketMessage(
              socket,
              JSON.stringify({ type: 'reauth', ticket: OPAQUE })
            );
            expectRetryableError(send);
            expect(closeCalls(close)).toEqual([]);
            expect(attachmentTicket(socket).exp).toBe(initialExp);
            const alarm = await state.storage.getAlarm();
            expect(alarm).not.toBeNull();
            expect(alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(initialExp * 1000);
          }

          await restored.webSocketMessage(
            socket,
            JSON.stringify({ type: 'reauth', ticket: RECOVERED_OPAQUE })
          );
          expect(sentFrames(send).at(-1)).toMatchObject({ type: 'reauthorized' });
          expect(closeCalls(close)).toEqual([]);
          expect(attachmentTicket(socket).exp).toBeGreaterThan(initialExp);
          expect(steps).toEqual([]);
          expect(authorize).toHaveBeenCalledTimes(1);
        }
      );
    }
  );

  it.each(KINDS)(
    'keeps a %s socket alive across transient account authorization outages and recovers',
    async kind => {
      const { principal, sessionID } = identity(kind, 'account-authorization-outage');
      const now = Math.floor(Date.now() / 1000);
      const initialExp = now + 60;
      const statuses = [503, 502, 429];
      const redeemer: NonNullable<Env['UTS_TICKETS']> = {
        async redeem(_ticket, audience, purpose, resource) {
          return redeemedResult(principal, audience, purpose, resource);
        },
      };
      const authorize = vi.spyOn(auth, 'authorizeUtsAccount').mockImplementation(async () => {
        const status = statuses.shift();
        return status === undefined
          ? undefined
          : Response.json(
              { error: { code: 'auth_unavailable', message: 'Account dependency unavailable' } },
              { status }
            );
      });
      const env: Env = { ...testEnv, UTS_TICKETS: redeemer };

      await runScenario(
        { kind, mode: 'uts', initialExp, principal, sessionID, env },
        async ({ restored, state, socket }) => {
          const { send, close } = observeSocket(socket);
          expect(attachmentTicket(socket).exp).toBe(initialExp);

          for (let attempt = 0; attempt < 3; attempt++) {
            await restored.webSocketMessage(
              socket,
              JSON.stringify({ type: 'reauth', ticket: OPAQUE })
            );
            expectRetryableError(send);
            expect(closeCalls(close)).toEqual([]);
            expect(attachmentTicket(socket).exp).toBe(initialExp);
            const alarm = await state.storage.getAlarm();
            expect(alarm).not.toBeNull();
            expect(alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(initialExp * 1000);
          }

          await restored.webSocketMessage(
            socket,
            JSON.stringify({ type: 'reauth', ticket: RECOVERED_OPAQUE })
          );
          expect(sentFrames(send).at(-1)).toMatchObject({ type: 'reauthorized' });
          expect(closeCalls(close)).toEqual([]);
          expect(attachmentTicket(socket).exp).toBeGreaterThan(initialExp);
          expect(statuses).toEqual([]);
          expect(authorize).toHaveBeenCalledTimes(4);
        }
      );
    }
  );

  it.each(KINDS)(
    'keeps a %s socket alive across transient signing-key lookup outages and recovers',
    async kind => {
      const { principal, sessionID } = identity(kind, 'signing-key-outage');
      const now = Math.floor(Date.now() / 1000);
      const initialExp = now + 60;

      await runScenario(
        { kind, mode: 'legacy', initialExp, principal, sessionID },
        async ({ restored, state, socket }) => {
          const { send, close } = observeSocket(socket);
          const signingKey = vi
            .spyOn(auth, 'syncSigningKey')
            .mockRejectedValueOnce(new DOMException('Injected STS timeout', 'TimeoutError'))
            .mockRejectedValueOnce(new Error('Injected STS crash'));
          const reauthToken = await legacyToken(
            kind,
            principal,
            sessionID,
            Math.floor(Date.now() / 1000) + 120
          );
          expect(attachmentTicket(socket).exp).toBe(initialExp);

          for (let attempt = 0; attempt < 2; attempt++) {
            await restored.webSocketMessage(
              socket,
              JSON.stringify({ type: 'reauth', ticket: reauthToken })
            );
            expectRetryableError(send);
            expect(closeCalls(close)).toEqual([]);
            expect(attachmentTicket(socket).exp).toBe(initialExp);
            const alarm = await state.storage.getAlarm();
            expect(alarm).not.toBeNull();
            expect(alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(initialExp * 1000);
          }

          await restored.webSocketMessage(
            socket,
            JSON.stringify({ type: 'reauth', ticket: reauthToken })
          );
          expect(sentFrames(send).at(-1)).toMatchObject({ type: 'reauthorized' });
          expect(closeCalls(close)).toEqual([]);
          expect(attachmentTicket(socket).exp).toBeGreaterThan(initialExp);
          expect(signingKey).toHaveBeenCalledTimes(3);
        }
      );
    }
  );

  it.each(KINDS)(
    'closes a %s socket with its ticket-expired code when verification settles after expiry',
    async kind => {
      const { principal, sessionID } = identity(kind, 'expired-during-verification');
      const now = Math.floor(Date.now() / 1000);
      const initialExp = now + 60;
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<unknown>();
      const redeemer: NonNullable<Env['UTS_TICKETS']> = {
        redeem: vi.fn(async () => {
          started.resolve();
          return await gate.promise;
        }),
      };
      const env: Env = { ...testEnv, UTS_TICKETS: redeemer };
      const expectedClose =
        kind === 'relay'
          ? { code: 1008, reason: 'Relay ticket expired' }
          : { code: 4001, reason: 'Ticket expired' };

      await runScenario(
        { kind, mode: 'uts', initialExp, principal, sessionID, env },
        async ({ restored, socket }) => {
          const { close } = observeSocket(socket);
          const pending = restored.webSocketMessage(
            socket,
            JSON.stringify({ type: 'reauth', ticket: OPAQUE })
          );
          await started.promise;
          const clock = vi.spyOn(Date, 'now').mockReturnValue(initialExp * 1000);
          try {
            gate.resolve({ status: 'unavailable' });
            await expect(pending).resolves.toBeUndefined();
          } finally {
            clock.mockRestore();
          }
          expect(closeCalls(close)).toEqual([expectedClose]);
        }
      );
    }
  );

  it.each(KINDS)(
    'closes a %s socket immediately on a permanent authorization denial',
    async kind => {
      const { principal, sessionID } = identity(kind, 'permanent-denial');
      const now = Math.floor(Date.now() / 1000);
      const initialExp = now + 60;
      const redeemer: NonNullable<Env['UTS_TICKETS']> = {
        async redeem(_ticket, audience, purpose, resource) {
          return redeemedResult(principal, audience, purpose, resource);
        },
      };
      vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(
        Response.json({ error: { code: 'sso_required' } }, { status: 403 })
      );
      const env: Env = { ...testEnv, UTS_TICKETS: redeemer };
      const expectedClose =
        kind === 'presence'
          ? { code: 4001, reason: 'Invalid reauthorization' }
          : { code: 1008, reason: 'Invalid reauthorization' };

      await runScenario(
        { kind, mode: 'uts', initialExp, principal, sessionID, env },
        async ({ restored, socket }) => {
          const { send, close } = observeSocket(socket);
          await restored.webSocketMessage(
            socket,
            JSON.stringify({ type: 'reauth', ticket: OPAQUE })
          );
          expect(closeCalls(close)).toEqual([expectedClose]);
          expect(
            sentFrames(send).some(
              frame =>
                frame.type === 'error' &&
                (frame.body as { code?: string } | undefined)?.code === 'auth_unavailable'
            )
          ).toBe(false);
        }
      );
    }
  );

  it.each(KINDS)(
    'closes a %s socket immediately on a non-retryable redemption refusal',
    async kind => {
      const { principal, sessionID } = identity(kind, 'permanent-redemption-refusal');
      const now = Math.floor(Date.now() / 1000);
      const initialExp = now + 60;
      const redeemer: NonNullable<Env['UTS_TICKETS']> = {
        async redeem() {
          return { status: 'invalid_ticket' };
        },
      };
      const env: Env = { ...testEnv, UTS_TICKETS: redeemer };
      const expectedClose =
        kind === 'presence'
          ? { code: 4001, reason: 'Invalid reauthorization' }
          : { code: 1008, reason: 'Invalid reauthorization' };

      await runScenario(
        { kind, mode: 'uts', initialExp, principal, sessionID, env },
        async ({ restored, socket }) => {
          const { close } = observeSocket(socket);
          await restored.webSocketMessage(
            socket,
            JSON.stringify({ type: 'reauth', ticket: OPAQUE })
          );
          expect(closeCalls(close)).toEqual([expectedClose]);
        }
      );
    }
  );
});
