import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeRemoteCredential } from './native-remote-credential';

const mocks = vi.hoisted(() => ({
  epoch: 1,
  sessionSync: vi.fn(),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  isCurrentAuthEpoch: (epoch: number) => epoch === mocks.epoch,
}));
vi.mock('@/lib/auth/uts-session-sync', () => ({
  mobileSessionSyncCredential: mocks.sessionSync,
}));

beforeEach(() => {
  mocks.epoch = 1;
  mocks.sessionSync.mockReset().mockResolvedValue('session-sync-credential');
});

describe('native remote credential', () => {
  it('relays the Session Sync credential minted from the UTS grant', async () => {
    await expect(nativeRemoteCredential(1)).resolves.toBe('session-sync-credential');
    expect(mocks.sessionSync).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('refuses an account that changed before the exchange', async () => {
    await expect(nativeRemoteCredential(2)).rejects.toThrow('account changed');
    expect(mocks.sessionSync).not.toHaveBeenCalled();
  });

  it('relays a Session Sync refusal instead of inventing a credential', async () => {
    mocks.sessionSync.mockRejectedValueOnce(new Error('resource_not_available'));
    await expect(nativeRemoteCredential(1)).rejects.toThrow('resource_not_available');
  });

  it('fences an account change while the credential resolves', async () => {
    const pending = Promise.withResolvers<string>();
    mocks.sessionSync.mockReturnValueOnce(pending.promise);
    const request = nativeRemoteCredential(1);
    mocks.epoch = 2;
    pending.resolve('session-sync-credential');
    await expect(request).rejects.toThrow('account changed');
  });
});
