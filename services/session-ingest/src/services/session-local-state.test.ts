import { beforeEach, describe, expect, it, vi } from 'vitest';

const { accessCache, ingest, userConnection } = vi.hoisted(() => ({
  accessCache: { remove: vi.fn() },
  ingest: { clear: vi.fn() },
  userConnection: { clearSession: vi.fn() },
}));

vi.mock('../dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => accessCache),
}));

vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(() => ingest),
}));

vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => userConnection),
}));

const { clearSessionLocalState } = await import('./session-local-state');

const env = {} as never;
const user = 'usr_1';
const session = 'ses_1';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('clearSessionLocalState', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('starts all three Durable Object RPCs concurrently before any settles', async () => {
    const calls = [deferred(), deferred(), deferred()];
    accessCache.remove.mockReturnValue(calls[0].promise);
    ingest.clear.mockReturnValue(calls[1].promise);
    userConnection.clearSession.mockReturnValue(calls[2].promise);

    let settled = false;
    const pending = clearSessionLocalState(env, user, session).then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(accessCache.remove).toHaveBeenCalledWith(session);
    expect(ingest.clear).toHaveBeenCalledWith({ kiloUserId: user, sessionId: session });
    expect(userConnection.clearSession).toHaveBeenCalledWith(session);
    expect(settled).toBe(false);

    calls[2].resolve();
    calls[0].resolve();
    calls[1].resolve();
    await pending;
    expect(settled).toBe(true);
  });

  it('propagates a rejected Durable Object RPC', async () => {
    accessCache.remove.mockResolvedValue(undefined);
    ingest.clear.mockResolvedValue(undefined);
    userConnection.clearSession.mockRejectedValue(new Error('connection cleanup failed'));

    await expect(clearSessionLocalState(env, user, session)).rejects.toThrow(
      'connection cleanup failed'
    );
  });

  it('starts no Durable Object RPC when the call scope is already expired', async () => {
    await expect(
      clearSessionLocalState(env, user, session, { deadlineAt: Date.now() - 1 })
    ).rejects.toThrow();

    expect(accessCache.remove).not.toHaveBeenCalled();
    expect(ingest.clear).not.toHaveBeenCalled();
    expect(userConnection.clearSession).not.toHaveBeenCalled();
  });

  it('starts no Durable Object RPC when the call scope is already superseded', async () => {
    const assertCurrent = vi.fn(() => {
      throw new Error('scope superseded');
    });

    await expect(
      clearSessionLocalState(env, user, session, {
        deadlineAt: Date.now() + 60_000,
        assertCurrent,
      })
    ).rejects.toThrow('scope superseded');

    expect(accessCache.remove).not.toHaveBeenCalled();
    expect(ingest.clear).not.toHaveBeenCalled();
    expect(userConnection.clearSession).not.toHaveBeenCalled();
  });

  it('rejects promptly when the call scope aborts while RPCs are in flight', async () => {
    accessCache.remove.mockReturnValue(new Promise(() => undefined));
    ingest.clear.mockReturnValue(new Promise(() => undefined));
    userConnection.clearSession.mockReturnValue(new Promise(() => undefined));
    const controller = new AbortController();

    const pending = clearSessionLocalState(env, user, session, {
      deadlineAt: Date.now() + 60_000,
      signal: controller.signal,
    });
    controller.abort();

    await expect(pending).rejects.toThrow();
  });
});
