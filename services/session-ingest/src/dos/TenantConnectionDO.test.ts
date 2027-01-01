import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orgMembershipRevocationKey } from '@kilocode/uts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { decodeProtectedHeader } from 'jose';
import type { Env } from '../env';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(state: unknown, env: unknown) {
      this.ctx = state;
      this.env = env;
    }
  },
}));

const rosterMocks = vi.hoisted(() => ({
  releaseLiveRoster: vi.fn(async () => undefined),
  claimLiveRoster: vi.fn(
    async (): Promise<{ claimed: Array<{ sessionId: string; fence: string }> }> => ({ claimed: [] })
  ),
}));

vi.mock('../services/live-roster', () => ({
  claimLiveRoster: rosterMocks.claimLiveRoster,
  readInterruptFence: vi.fn(),
  releaseLiveRoster: rosterMocks.releaseLiveRoster,
}));

const dbMocks = vi.hoisted(() => ({ getWorkerDb: vi.fn(() => ({})) }));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: dbMocks.getWorkerDb }));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper: vi.fn(async () => ({ pepper: null, blocked: false })),
}));

import { getTenantConnection, TenantConnectionDO } from './TenantConnectionDO';

const SESSION_ID = 'ses_12345678901234567890123456';
const DROPPED_SESSION_ID = 'ses_22345678901234567890123456';
const NEW_SESSION_ID = 'ses_32345678901234567890123456';
const CONNECTION = 'postgres://fixture';

function makeSocket() {
  const attachment = {
    sub: 'usr_1',
    sid: crypto.randomUUID(),
    issuedAt: 1,
    expiresAt: 4_102_444_800,
    organizationId: null,
    incarnation: crypto.randomUUID(),
    claims: [{ sessionId: SESSION_ID, fence: crypto.randomUUID() }],
  };
  const socket = {
    attachment,
    close: vi.fn<(code?: number, reason?: string) => void>(),
    deserializeAttachment: () => attachment,
  };
  return socket;
}

it('closes a roster socket when the next heartbeat sees a revoked signing key', async () => {
  const fixture = await createUtsFixture();
  const { kid } = decodeProtectedHeader(
    await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.register' })
  );
  if (!kid) throw new Error('Missing fixture signing key');
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const original = makeSocket();
  const socket = {
    ...original,
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    serializeAttachment: vi.fn(),
    deserializeAttachment: () => ({
      ...original.attachment,
      issuedAt: Math.floor(start / 1000),
      kid,
    }),
  };
  const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
  const heartbeat = JSON.stringify({
    type: 'heartbeat',
    instanceId: crypto.randomUUID(),
    sessionIds: [],
  });
  try {
    await instance.webSocketMessage(socket as never, heartbeat);
    expect(socket.send).toHaveBeenCalledOnce();

    await fixture.setRevokedKids([kid]);
    clock.mockReturnValue(start + 30_000);
    await instance.webSocketMessage(socket as never, heartbeat);
    expect(socket.close).toHaveBeenCalledWith(4401, 'Grant check refused');
    expect(socket.send).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it('closes an org-scoped roster socket and denies interrupt dispatch on org membership cutoff without affecting personal sockets', async () => {
  const fixture = await createUtsFixture();
  const orgId = crypto.randomUUID();
  const { kid } = decodeProtectedHeader(
    await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.register', org: orgId })
  );
  if (!kid) throw new Error('Missing fixture signing key');
  const start = Date.now();
  const issuedAt = Math.floor(start / 1000);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const sharedSid = crypto.randomUUID();
  const instanceId = crypto.randomUUID();
  const fence = crypto.randomUUID();
  const orgIncarnation = crypto.randomUUID();

  const orgAttachment = {
    sub: 'usr_1',
    sid: sharedSid,
    issuedAt,
    expiresAt: 4_102_444_800,
    organizationId: orgId,
    incarnation: orgIncarnation,
    claims: [{ sessionId: SESSION_ID, fence }],
    instanceId,
    kid,
  };
  const orgSocket = {
    readyState: WebSocket.OPEN,
    close: vi.fn(),
    send: vi.fn(),
    serializeAttachment: vi.fn(),
    deserializeAttachment: () => orgAttachment,
  };
  const personalAttachment = {
    ...orgAttachment,
    organizationId: null,
    incarnation: crypto.randomUUID(),
  };
  const personalSocket = {
    readyState: WebSocket.OPEN,
    close: vi.fn(),
    send: vi.fn(),
    serializeAttachment: vi.fn(),
    deserializeAttachment: () => personalAttachment,
  };

  const ctx = {
    getWebSockets: (tag?: string) => (tag === orgIncarnation ? [orgSocket] : []),
    waitUntil: vi.fn(),
    storage: {},
  };
  const instance = new TenantConnectionDO(
    ctx as never,
    {
      HYPERDRIVE: { connectionString: CONNECTION },
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    } as never
  );
  const heartbeat = JSON.stringify({
    type: 'heartbeat',
    instanceId,
    sessionIds: [],
  });
  try {
    await instance.webSocketMessage(orgSocket as never, heartbeat);
    expect(orgSocket.send).toHaveBeenCalledOnce();

    await fixture.setRevokedBefore({
      [await orgMembershipRevocationKey('usr_1', orgId)]: issuedAt,
    });
    clock.mockReturnValue(start + 31_000);

    await instance.webSocketMessage(orgSocket as never, heartbeat);
    expect(orgSocket.close).toHaveBeenCalledWith(4401, 'Grant check refused');

    // Dispatching an interrupt for the removed org is denied before touching the socket.
    const dispatchResult = await instance.dispatchInterrupt({
      expiresAt: start + 60_000,
      grant: {
        sub: 'usr_1',
        sid: sharedSid,
        issuedAt,
        expiresAt: 4_102_444_800,
        organizationId: orgId,
      },
      target: {
        command: 'interrupt',
        sessionId: SESSION_ID,
        organizationId: orgId,
        worktreeId: null,
        connectionId: orgIncarnation,
        fence,
        instanceId,
      },
    });
    expect(dispatchResult).toBe('denied');

    // Personal roster socket sharing the same personal sid stays open.
    await instance.webSocketMessage(personalSocket as never, heartbeat);
    expect(personalSocket.close).not.toHaveBeenCalled();
    expect(personalSocket.send).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

describe('TenantConnectionDO heartbeat', () => {
  beforeEach(() => {
    rosterMocks.releaseLiveRoster.mockReset();
    rosterMocks.releaseLiveRoster.mockResolvedValue(undefined);
    rosterMocks.claimLiveRoster.mockReset();
    rosterMocks.claimLiveRoster.mockResolvedValue({ claimed: [] });
    dbMocks.getWorkerDb.mockClear();
  });

  it('claims advertised sessions and releases dropped claims in one call', async () => {
    const fixture = await createUtsFixture();
    const { kid } = decodeProtectedHeader(
      await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.register' })
    );
    if (!kid) throw new Error('Missing fixture signing key');
    const attachment = {
      sub: 'usr_1',
      sid: crypto.randomUUID(),
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: 4_102_444_800,
      organizationId: null,
      incarnation: crypto.randomUUID(),
      claims: [
        { sessionId: SESSION_ID, fence: crypto.randomUUID() },
        { sessionId: DROPPED_SESSION_ID, fence: crypto.randomUUID() },
      ],
      instanceId: crypto.randomUUID(),
      kid,
    };
    const socket = {
      readyState: WebSocket.OPEN,
      close: vi.fn(),
      send: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: () => attachment,
    };
    const confirmedClaims = [{ sessionId: SESSION_ID, fence: crypto.randomUUID() }];
    rosterMocks.claimLiveRoster.mockResolvedValueOnce({ claimed: confirmedClaims });
    const heartbeat = JSON.stringify({
      type: 'heartbeat',
      instanceId: attachment.instanceId,
      sessionIds: [SESSION_ID, NEW_SESSION_ID],
    });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });

    await instance.webSocketMessage(socket as never, heartbeat);

    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_1',
      organizationId: null,
      incarnation: attachment.incarnation,
      sessionIds: [SESSION_ID, NEW_SESSION_ID],
      releaseSessionIds: [DROPPED_SESSION_ID],
      leaseUntil: new Date(attachment.expiresAt * 1000),
    });
    expect(rosterMocks.releaseLiveRoster).not.toHaveBeenCalled();
    expect(socket.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'heartbeat_ack',
        confirmedClaims,
      })
    );
  });

  it('logs a structured heartbeat error before closing with 1013', async () => {
    const fixture = await createUtsFixture();
    const { kid } = decodeProtectedHeader(
      await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.register' })
    );
    if (!kid) throw new Error('Missing fixture signing key');
    const attachment = {
      sub: 'usr_1',
      sid: crypto.randomUUID(),
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: 4_102_444_800,
      organizationId: null,
      incarnation: crypto.randomUUID(),
      claims: [],
      instanceId: crypto.randomUUID(),
      kid,
    };
    const events: string[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      close: vi.fn((code?: number, reason?: string) => {
        events.push(`close:${code}:${reason}`);
      }),
      send: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: () => attachment,
    };
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      events.push('log');
      expect(args).toEqual([
        'Tenant roster heartbeat failed',
        {
          errorClass: 'Error',
          scope: 'tenant-roster-heartbeat',
          connectionId: attachment.incarnation,
        },
      ]);
      expect(JSON.stringify(args)).not.toContain('database credentials');
    });
    rosterMocks.claimLiveRoster.mockRejectedValueOnce(new Error('database credentials'));
    const heartbeat = JSON.stringify({
      type: 'heartbeat',
      instanceId: attachment.instanceId,
      sessionIds: [SESSION_ID],
    });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });

    try {
      await instance.webSocketMessage(socket as never, heartbeat);

      expect(error).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['log', 'close:1013:Roster unavailable']);
      expect(socket.close).toHaveBeenCalledWith(1013, 'Roster unavailable');
    } finally {
      error.mockRestore();
    }
  });
});

function makeDO(env: Partial<Env> = {}) {
  const ctx = { getWebSockets: () => [], waitUntil: vi.fn(), storage: {} };
  return new TenantConnectionDO(
    ctx as never,
    {
      HYPERDRIVE: { connectionString: CONNECTION },
      ...env,
    } as never
  );
}

describe('TenantConnectionDO WebSocket close', () => {
  beforeEach(() => {
    rosterMocks.releaseLiveRoster.mockReset();
    rosterMocks.releaseLiveRoster.mockResolvedValue(undefined);
    dbMocks.getWorkerDb.mockClear();
  });

  it('resolves a tenant by name', () => {
    const stub = {};
    const getByName = vi.fn(() => stub);

    expect(
      getTenantConnection({ TENANT_CONNECTION_DO: { getByName } } as never, 'usr_1', null)
    ).toBe(stub);
    expect(getByName).toHaveBeenCalledWith(JSON.stringify(['usr_1', null]));
  });

  it('releases the roster claims and answers the peer close code', async () => {
    const socket = makeSocket();
    await makeDO().webSocketClose(socket as never, 4401, 'roster ended');

    expect(rosterMocks.releaseLiveRoster).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_1',
      organizationId: null,
      incarnation: socket.attachment.incarnation,
      sessionIds: [SESSION_ID],
    });
    expect(socket.close).toHaveBeenCalledWith(4401, 'roster ended');
  });

  it('replaces a close code a frame cannot carry with 1000', async () => {
    const socket = makeSocket();
    await makeDO().webSocketClose(socket as never, 1005, '');

    expect(socket.close).toHaveBeenCalledWith(1000, '');
  });

  it('cuts an over-long close reason to the frame limit on a character boundary', async () => {
    const socket = makeSocket();
    await makeDO().webSocketClose(socket as never, 1000, 'é'.repeat(100));

    const call = socket.close.mock.calls[0];
    if (call === undefined) throw new Error('missing close call');
    const [code, reason] = call;
    expect(code).toBe(1000);
    expect(new TextEncoder().encode(reason).byteLength).toBeLessThanOrEqual(123);
    expect(reason).toBe('é'.repeat(61));
  });

  it('releases the roster before closing after a transport error', async () => {
    const socket = makeSocket();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await makeDO().webSocketError(socket as never, new Error('socket error'));

    expect(rosterMocks.releaseLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledWith(1011, 'Connection error');
    expect(error).toHaveBeenCalledWith('Tenant connection WebSocket error', {
      errorClass: 'Error',
    });
    error.mockRestore();
  });

  it('closes only after the roster release settles', async () => {
    const release = Promise.withResolvers<undefined>();
    rosterMocks.releaseLiveRoster.mockReturnValueOnce(release.promise);
    const socket = makeSocket();

    const closing = makeDO().webSocketClose(socket as never, 1000, 'done');
    const releaseCalls = rosterMocks.releaseLiveRoster.mock;
    for (let turn = 0; turn < 20 && releaseCalls.calls.length === 0; turn += 1) {
      await Promise.resolve();
    }
    expect(rosterMocks.releaseLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();

    release.resolve(undefined);
    await closing;
    expect(socket.close).toHaveBeenCalledWith(1000, 'done');
  });

  it('answers a transport error only after the roster release settles', async () => {
    const release = Promise.withResolvers<undefined>();
    rosterMocks.releaseLiveRoster.mockReturnValueOnce(release.promise);
    const socket = makeSocket();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const closing = makeDO().webSocketError(socket as never, new Error('socket error'));
    const releaseCalls = rosterMocks.releaseLiveRoster.mock;
    for (let turn = 0; turn < 20 && releaseCalls.calls.length === 0; turn += 1) {
      await Promise.resolve();
    }
    expect(rosterMocks.releaseLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();

    release.resolve(undefined);
    await closing;
    expect(socket.close).toHaveBeenCalledWith(1011, 'Connection error');
    error.mockRestore();
  });

  it('still completes the handshake when the release fails', async () => {
    rosterMocks.releaseLiveRoster.mockRejectedValue(new TypeError('database down'));
    const socket = makeSocket();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await makeDO().webSocketClose(socket as never, 1000, 'done');
    await makeDO().webSocketError(socket as never, new Error('socket error'));

    expect(error).toHaveBeenCalledWith('Failed to release tenant roster claims', {
      errorClass: 'TypeError',
    });
    expect(socket.close).toHaveBeenNthCalledWith(1, 1000, 'done');
    expect(socket.close).toHaveBeenNthCalledWith(2, 1011, 'Connection error');
    error.mockRestore();
  });
});
