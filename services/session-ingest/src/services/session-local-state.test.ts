import { beforeEach, describe, expect, it, vi } from 'vitest';

const { remove, clear, clearSession } = vi.hoisted(() => ({
  remove: vi.fn(),
  clear: vi.fn(),
  clearSession: vi.fn(),
}));

vi.mock('../dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => ({ remove })),
}));

vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(() => ({ clear })),
}));

vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => ({ clearSession })),
}));

const { clearSessionLocalState } = await import('./session-local-state');

const env = {} as never;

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

  it('starts all three cleanup calls before awaiting any of them', async () => {
    const accessCacheRemoval = deferred();
    const ingestClear = deferred();
    const userConnectionClear = deferred();
    remove.mockReturnValueOnce(accessCacheRemoval.promise);
    clear.mockReturnValueOnce(ingestClear.promise);
    clearSession.mockReturnValueOnce(userConnectionClear.promise);

    const pending = clearSessionLocalState(env, 'usr_1', 'ses_1');

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('ses_1');
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith({ kiloUserId: 'usr_1', sessionId: 'ses_1' });
    expect(clearSession).toHaveBeenCalledTimes(1);
    expect(clearSession).toHaveBeenCalledWith('ses_1');

    accessCacheRemoval.resolve(undefined);
    ingestClear.resolve(undefined);
    userConnectionClear.resolve(undefined);
    await expect(pending).resolves.toBeUndefined();
  });

  it('does not resolve until every started cleanup has settled', async () => {
    remove.mockResolvedValueOnce(undefined);
    clear.mockResolvedValueOnce(undefined);
    const userConnectionClear = deferred();
    clearSession.mockReturnValueOnce(userConnectionClear.promise);

    let settled = false;
    const pending = clearSessionLocalState(env, 'usr_1', 'ses_1').then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    userConnectionClear.resolve(undefined);
    await expect(pending).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it('rejects when any cleanup fails while the other cleanups are already in flight', async () => {
    remove.mockRejectedValueOnce(new Error('access cache cleanup failed'));
    clear.mockResolvedValueOnce(undefined);
    clearSession.mockResolvedValueOnce(undefined);

    await expect(clearSessionLocalState(env, 'usr_1', 'ses_1')).rejects.toThrow(
      'access cache cleanup failed'
    );
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clearSession).toHaveBeenCalledTimes(1);
  });

  it('wraps every cleanup call in the caller scope', async () => {
    remove.mockResolvedValue(undefined);
    clear.mockResolvedValue(undefined);
    clearSession.mockResolvedValue(undefined);

    await expect(
      clearSessionLocalState(env, 'usr_1', 'ses_1', { deadlineAt: Number.NaN })
    ).rejects.toThrow(RangeError);
    expect(remove).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(clearSession).not.toHaveBeenCalled();
  });
});
