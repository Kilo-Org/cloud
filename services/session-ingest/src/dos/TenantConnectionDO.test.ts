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
    async (
      _db?: unknown,
      _params?: { sessionIds?: readonly string[] }
    ): Promise<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused?: string[];
    }> => ({ claimed: [], refused: [] })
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

async function rosterFixture() {
  const fixture = await createUtsFixture();
  const { kid } = decodeProtectedHeader(
    await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.register' })
  );
  if (!kid) throw new Error('Missing fixture signing key');
  return { fixture, kid };
}

function makeHeartbeatSocket(
  kid: string,
  options: {
    instanceId?: string;
    claims?: Array<{ sessionId: string; fence: string }>;
    expiresAt?: number;
  } = {}
) {
  let attachment: {
    sub: string;
    sid: string;
    issuedAt: number;
    expiresAt: number;
    organizationId: string | null;
    incarnation: string;
    claims: Array<{ sessionId: string; fence: string }>;
    kid: string;
    instanceId?: string;
  } = {
    sub: 'usr_1',
    sid: crypto.randomUUID(),
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: options.expiresAt ?? 4_102_444_800,
    organizationId: null,
    incarnation: crypto.randomUUID(),
    claims: options.claims ?? [],
    kid,
  };
  if (options.instanceId !== undefined) attachment.instanceId = options.instanceId;
  return {
    get attachment() {
      return attachment;
    },
    readyState: WebSocket.OPEN,
    close: vi.fn<(code?: number, reason?: string) => void>(),
    send: vi.fn<(message: string) => void>(),
    serializeAttachment: vi.fn((value: typeof attachment) => {
      attachment = structuredClone(value);
    }),
    deserializeAttachment: () => structuredClone(attachment),
  };
}

function heartbeatMessage(
  instanceId: string,
  sessionIds: readonly string[],
  confirmationId?: string
) {
  return JSON.stringify({
    type: 'heartbeat',
    instanceId,
    sessionIds,
    ...(confirmationId === undefined ? {} : { confirmationId }),
  });
}

function ackMessage(
  confirmationId: string | undefined,
  confirmedClaims: Array<{ sessionId: string; fence: string }>
) {
  return JSON.stringify({
    type: 'heartbeat_ack',
    confirmationId,
    confirmedClaims,
  });
}

function mockClaimedByRoster(fences: Record<string, string>) {
  rosterMocks.claimLiveRoster.mockImplementation(async (_db, params) => ({
    claimed: [...new Set(params?.sessionIds ?? [])].map(sessionId => ({
      sessionId,
      fence: fences[sessionId] ?? (fences[sessionId] = crypto.randomUUID()),
    })),
    refused: [],
  }));
}

async function waitForCalls(count: number) {
  await vi.waitFor(() => {
    expect(rosterMocks.claimLiveRoster.mock.calls.length).toBeGreaterThanOrEqual(count);
  });
}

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

  it('reuses a cached roster for unchanged deduplicated heartbeats until the TTL boundary', async () => {
    const { fixture, kid } = await rosterFixture();
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const instanceId = crypto.randomUUID();
      const socket = makeHeartbeatSocket(kid, { instanceId });
      const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
      const fences = {
        [SESSION_ID]: crypto.randomUUID(),
        [NEW_SESSION_ID]: crypto.randomUUID(),
      };
      mockClaimedByRoster(fences);
      const firstAckId = crypto.randomUUID();
      const secondAckId = crypto.randomUUID();
      const thirdAckId = crypto.randomUUID();

      await instance.webSocketMessage(
        socket as never,
        heartbeatMessage(instanceId, [SESSION_ID, NEW_SESSION_ID], firstAckId)
      );
      expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
      expect(socket.send).toHaveBeenLastCalledWith(
        ackMessage(firstAckId, [
          { sessionId: SESSION_ID, fence: fences[SESSION_ID] },
          { sessionId: NEW_SESSION_ID, fence: fences[NEW_SESSION_ID] },
        ])
      );

      now += 10_000;
      await instance.webSocketMessage(
        socket as never,
        heartbeatMessage(instanceId, [NEW_SESSION_ID, SESSION_ID, SESSION_ID], secondAckId)
      );
      expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
      expect(socket.send).toHaveBeenLastCalledWith(
        ackMessage(secondAckId, [
          { sessionId: SESSION_ID, fence: fences[SESSION_ID] },
          { sessionId: NEW_SESSION_ID, fence: fences[NEW_SESSION_ID] },
        ])
      );

      now += 5_000;
      await instance.webSocketMessage(
        socket as never,
        heartbeatMessage(instanceId, [SESSION_ID, NEW_SESSION_ID], thirdAckId)
      );
      expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);
      expect(socket.send).toHaveBeenLastCalledWith(
        ackMessage(thirdAckId, [
          { sessionId: SESSION_ID, fence: fences[SESSION_ID] },
          { sessionId: NEW_SESSION_ID, fence: fences[NEW_SESSION_ID] },
        ])
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('invalidates the cache on a changed roster and releases dropped claims', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    const fences: Record<string, string> = {};
    mockClaimedByRoster(fences);

    await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.attachment.claims).toEqual([
      { sessionId: SESSION_ID, fence: fences[SESSION_ID] },
    ]);

    const changedAckId = crypto.randomUUID();
    await instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [NEW_SESSION_ID], changedAckId)
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);
    expect(rosterMocks.claimLiveRoster).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_1',
      organizationId: null,
      incarnation: socket.attachment.incarnation,
      sessionIds: [NEW_SESSION_ID],
      releaseSessionIds: [SESSION_ID],
      leaseUntil: new Date(socket.attachment.expiresAt * 1000),
    });
    expect(socket.send).toHaveBeenLastCalledWith(
      ackMessage(changedAckId, [{ sessionId: NEW_SESSION_ID, fence: fences[NEW_SESSION_ID] }])
    );

    await instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [NEW_SESSION_ID])
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);
  });

  it('does not cache refused claims or serve a cache hit past grant expiry', async () => {
    const { fixture, kid } = await rosterFixture();
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const instanceId = crypto.randomUUID();
      const expiresAt = now / 1000 + 10;
      const socket = makeHeartbeatSocket(kid, { instanceId, expiresAt });
      const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
      const fence = crypto.randomUUID();
      rosterMocks.claimLiveRoster
        .mockResolvedValueOnce({ claimed: [], refused: [SESSION_ID] })
        .mockResolvedValueOnce({ claimed: [{ sessionId: SESSION_ID, fence }], refused: [] });

      await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
      await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
      expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);

      now = expiresAt * 1000;
      await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
      expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);
      expect(socket.close).toHaveBeenCalledWith(1012, 'Renew roster credential');
    } finally {
      clock.mockRestore();
    }
  });

  it('rechecks live revocation on a roster cache hit', async () => {
    const { fixture, kid } = await rosterFixture();
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const instanceId = crypto.randomUUID();
      const socket = makeHeartbeatSocket(kid, { instanceId });
      const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
      mockClaimedByRoster({ [SESSION_ID]: crypto.randomUUID() });

      await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
      expect(socket.send).toHaveBeenCalledTimes(1);

      await fixture.setRevokedKids([kid]);
      now += 5_000;
      await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
      expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
      expect(socket.send).toHaveBeenCalledTimes(1);
      expect(socket.close).toHaveBeenCalledWith(4401, 'Grant check refused');
    } finally {
      clock.mockRestore();
    }
  });

  it('evicts the oldest cached socket past the global bound and discards cache on hibernation', async () => {
    const { fixture, kid } = await rosterFixture();
    const env = { WORKER_ENV: 'development', UTS_FEED: fixture.feed };
    const sockets = Array.from({ length: 513 }, () =>
      makeHeartbeatSocket(kid, { instanceId: crypto.randomUUID() })
    );
    const instance = makeDO(env);
    mockClaimedByRoster({ [SESSION_ID]: crypto.randomUUID() });
    for (const socket of sockets) {
      await instance.webSocketMessage(
        socket as never,
        heartbeatMessage(socket.attachment.instanceId!, [SESSION_ID])
      );
    }
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(513);

    const oldest = sockets[0]!;
    await instance.webSocketMessage(
      oldest as never,
      heartbeatMessage(oldest.attachment.instanceId!, [SESSION_ID])
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(514);

    const newest = sockets[512]!;
    await instance.webSocketMessage(
      newest as never,
      heartbeatMessage(newest.attachment.instanceId!, [SESSION_ID])
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(514);

    const restarted = makeDO(env);
    await restarted.webSocketMessage(
      newest as never,
      heartbeatMessage(newest.attachment.instanceId!, [SESSION_ID])
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(515);
  });

  it('keeps only the latest pending heartbeat and echoes each processed confirmation id', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    const claim = Promise.withResolvers<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused: string[];
    }>();
    rosterMocks.claimLiveRoster.mockReturnValueOnce(claim.promise);
    const activeAckId = crypto.randomUUID();
    const supersededAckId = crypto.randomUUID();
    const pendingAckId = crypto.randomUUID();

    const active = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [SESSION_ID], activeAckId)
    );
    await waitForCalls(1);
    const superseded = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [SESSION_ID], supersededAckId)
    );
    const pending = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [SESSION_ID], pendingAckId)
    );
    await instance.webSocketMessage(
      socket as never,
      JSON.stringify({ type: 'response', id: crypto.randomUUID(), result: { ok: true } })
    );
    expect(socket.close).not.toHaveBeenCalled();

    const claims = [{ sessionId: SESSION_ID, fence: crypto.randomUUID() }];
    claim.resolve({ claimed: claims, refused: [] });
    await Promise.all([active, superseded, pending]);

    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.send.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      { type: 'heartbeat_ack', confirmationId: activeAckId, confirmedClaims: claims },
      { type: 'heartbeat_ack', confirmationId: pendingAckId, confirmedClaims: claims },
    ]);
  });

  it('processes a changed pending roster after the active claim without reusing its claims', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    const first = Promise.withResolvers<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused: string[];
    }>();
    const second = Promise.withResolvers<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused: string[];
    }>();
    rosterMocks.claimLiveRoster
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const firstAckId = crypto.randomUUID();
    const secondAckId = crypto.randomUUID();
    const firstFence = crypto.randomUUID();
    const secondFence = crypto.randomUUID();

    const active = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [SESSION_ID], firstAckId)
    );
    await waitForCalls(1);
    const pending = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [NEW_SESSION_ID], secondAckId)
    );
    first.resolve({
      claimed: [{ sessionId: SESSION_ID, fence: firstFence }],
      refused: [],
    });
    await waitForCalls(2);
    expect(rosterMocks.claimLiveRoster).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_1',
      organizationId: null,
      incarnation: socket.attachment.incarnation,
      sessionIds: [NEW_SESSION_ID],
      releaseSessionIds: [SESSION_ID],
      leaseUntil: new Date(socket.attachment.expiresAt * 1000),
    });
    second.resolve({
      claimed: [{ sessionId: NEW_SESSION_ID, fence: secondFence }],
      refused: [],
    });
    await Promise.all([active, pending]);

    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);
    expect(socket.send.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      {
        type: 'heartbeat_ack',
        confirmationId: firstAckId,
        confirmedClaims: [{ sessionId: SESSION_ID, fence: firstFence }],
      },
      {
        type: 'heartbeat_ack',
        confirmationId: secondAckId,
        confirmedClaims: [{ sessionId: NEW_SESSION_ID, fence: secondFence }],
      },
    ]);
    expect(socket.attachment.claims).toEqual([{ sessionId: NEW_SESSION_ID, fence: secondFence }]);
  });

  it('rejects an instance change during an in-flight heartbeat', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    const claim = Promise.withResolvers<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused: string[];
    }>();
    rosterMocks.claimLiveRoster.mockReturnValueOnce(claim.promise);

    const active = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [SESSION_ID], crypto.randomUUID())
    );
    await waitForCalls(1);
    const changed = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(crypto.randomUUID(), [SESSION_ID], crypto.randomUUID())
    );
    await changed;
    expect(socket.close).toHaveBeenCalledWith(1008, 'Instance changed');

    claim.resolve({
      claimed: [{ sessionId: SESSION_ID, fence: crypto.randomUUID() }],
      refused: [],
    });
    await active;
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it('stops a cached socket on a malformed frame without starting more work', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    mockClaimedByRoster({ [SESSION_ID]: crypto.randomUUID() });

    await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
    await instance.webSocketMessage(socket as never, '{');
    expect(socket.close).toHaveBeenCalledWith(1007, 'Invalid heartbeat');
    await instance.webSocketMessage(socket as never, heartbeatMessage(instanceId, [SESSION_ID]));
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.send).toHaveBeenCalledTimes(1);
  });

  it('keeps other sockets independent when one socket closes', async () => {
    const { fixture, kid } = await rosterFixture();
    const env = { WORKER_ENV: 'development', UTS_FEED: fixture.feed };
    const instance = makeDO(env);
    const firstInstance = crypto.randomUUID();
    const secondInstance = crypto.randomUUID();
    const first = makeHeartbeatSocket(kid, { instanceId: firstInstance });
    const second = makeHeartbeatSocket(kid, { instanceId: secondInstance });
    mockClaimedByRoster({ [SESSION_ID]: crypto.randomUUID() });

    await instance.webSocketMessage(first as never, heartbeatMessage(firstInstance, [SESSION_ID]));
    await instance.webSocketMessage(
      second as never,
      heartbeatMessage(secondInstance, [SESSION_ID])
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);

    await instance.webSocketClose(first as never, 1000, 'done');
    await instance.webSocketMessage(
      second as never,
      heartbeatMessage(secondInstance, [SESSION_ID], crypto.randomUUID())
    );
    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(2);
    expect(second.send).toHaveBeenCalledTimes(2);
    expect(second.close).not.toHaveBeenCalled();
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

  it('waits for the active claim, discards pending work and releases its final claims on close', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    const claim = Promise.withResolvers<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused: string[];
    }>();
    rosterMocks.claimLiveRoster.mockReturnValueOnce(claim.promise);

    const active = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [SESSION_ID], crypto.randomUUID())
    );
    await waitForCalls(1);
    const pending = instance.webSocketMessage(
      socket as never,
      heartbeatMessage(instanceId, [NEW_SESSION_ID], crypto.randomUUID())
    );
    const closing = instance.webSocketClose(socket as never, 1000, 'done');
    expect(rosterMocks.releaseLiveRoster).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();

    const fence = crypto.randomUUID();
    claim.resolve({
      claimed: [{ sessionId: SESSION_ID, fence }],
      refused: [],
    });
    await Promise.all([active, pending, closing]);

    expect(rosterMocks.claimLiveRoster).toHaveBeenCalledTimes(1);
    expect(socket.send).not.toHaveBeenCalled();
    expect(rosterMocks.releaseLiveRoster).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_1',
      organizationId: null,
      incarnation: socket.attachment.incarnation,
      sessionIds: [SESSION_ID],
    });
    expect(socket.close).toHaveBeenCalledWith(1000, 'done');
  });

  it('waits for the active claim and releases its final claims before an error close', async () => {
    const { fixture, kid } = await rosterFixture();
    const instanceId = crypto.randomUUID();
    const socket = makeHeartbeatSocket(kid, { instanceId });
    const instance = makeDO({ WORKER_ENV: 'development', UTS_FEED: fixture.feed });
    const claim = Promise.withResolvers<{
      claimed: Array<{ sessionId: string; fence: string }>;
      refused: string[];
    }>();
    rosterMocks.claimLiveRoster.mockReturnValueOnce(claim.promise);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const active = instance.webSocketMessage(
        socket as never,
        heartbeatMessage(instanceId, [SESSION_ID], crypto.randomUUID())
      );
      await waitForCalls(1);
      const closing = instance.webSocketError(socket as never, new Error('socket error'));
      expect(rosterMocks.releaseLiveRoster).not.toHaveBeenCalled();
      expect(socket.close).not.toHaveBeenCalled();

      claim.resolve({
        claimed: [{ sessionId: SESSION_ID, fence: crypto.randomUUID() }],
        refused: [],
      });
      await Promise.all([active, closing]);

      expect(rosterMocks.releaseLiveRoster).toHaveBeenCalledWith(expect.anything(), {
        kiloUserId: 'usr_1',
        organizationId: null,
        incarnation: socket.attachment.incarnation,
        sessionIds: [SESSION_ID],
      });
      expect(socket.close).toHaveBeenCalledWith(1011, 'Connection error');
    } finally {
      error.mockRestore();
    }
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
