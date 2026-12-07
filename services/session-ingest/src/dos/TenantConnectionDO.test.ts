import { beforeEach, describe, expect, it, vi } from 'vitest';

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
}));

vi.mock('../services/live-roster', () => ({
  claimLiveRoster: vi.fn(),
  liveRosterEnabled: vi.fn(() => true),
  readInterruptFence: vi.fn(),
  releaseLiveRoster: rosterMocks.releaseLiveRoster,
}));

vi.mock('../uts-user-gate', () => ({ checkUtsSession: vi.fn() }));

const dbMocks = vi.hoisted(() => ({ getWorkerDb: vi.fn(() => ({})) }));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: dbMocks.getWorkerDb }));

import { getTenantConnection, TenantConnectionDO } from './TenantConnectionDO';

const SESSION_ID = 'ses_12345678901234567890123456';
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

function makeDO() {
  const ctx = { getWebSockets: () => [], waitUntil: vi.fn(), storage: {} };
  return new TenantConnectionDO(
    ctx as never,
    {
      HYPERDRIVE: { connectionString: CONNECTION },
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
