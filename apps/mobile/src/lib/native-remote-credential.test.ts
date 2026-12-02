import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeRemoteCredential } from './native-remote-credential';
import { clearActiveToken, setActiveToken } from '@/lib/auth/token-owner';
import type * as TokenOwnerModule from '@/lib/auth/token-owner';

const mocks = vi.hoisted(() => ({
  epoch: 1,
  tearingDown: false,
  expiresAtMs: null as number | null,
  token: vi.fn(),
  refresh: vi.fn(),
  hosted: false,
  guided: false,
  sessionSync: vi.fn(),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => mocks.epoch,
  isCurrentAuthEpoch: (epoch: number) => epoch === mocks.epoch,
}));
vi.mock('@/lib/auth/credentials', () => ({
  performRefresh: mocks.refresh,
  REFRESH_MARGIN_MS: 30_000,
}));
vi.mock('@/lib/auth/token-owner', async importOriginal => ({
  ...(await importOriginal<typeof TokenOwnerModule>()),
  getAuthTokenForRequest: mocks.token,
  getActiveToken: () => ({ expiresAtMs: mocks.expiresAtMs }),
  isSignOutTeardownActive: () => mocks.tearingDown,
}));
vi.mock('@/lib/auth/token-issuer', () => ({
  get MOBILE_USES_UTS() {
    return mocks.hosted;
  },
  get MOBILE_GUIDED_RECONNECT() {
    return mocks.guided;
  },
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('expo-secure-store', () => ({}));
vi.mock('@/lib/auth/uts-session-sync', () => ({
  mobileSessionSyncCredential: mocks.sessionSync,
}));

beforeEach(() => {
  mocks.epoch = 1;
  mocks.tearingDown = false;
  mocks.expiresAtMs = null;
  mocks.hosted = false;
  mocks.guided = false;
  clearActiveToken();
  mocks.token.mockReset().mockResolvedValue('native-device-token');
  mocks.refresh.mockReset().mockResolvedValue({ kind: 'ok' });
  mocks.sessionSync.mockReset().mockResolvedValue('session-sync-credential');
});

describe('native remote credential', () => {
  it('uses the signed-in device credential without minting a second API token', async () => {
    await expect(nativeRemoteCredential(1)).resolves.toBe('native-device-token');
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('refreshes an expiring access credential before grant exchange', async () => {
    mocks.expiresAtMs = Date.now() + 1000;
    mocks.token.mockResolvedValueOnce('old').mockResolvedValueOnce('new');
    await expect(nativeRemoteCredential(1)).resolves.toBe('new');
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves a sufficiently fresh credential alone', async () => {
    mocks.expiresAtMs = Date.now() + 300_000;
    await expect(nativeRemoteCredential(1)).resolves.toBe('native-device-token');
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('refuses sign-out before accessing credential storage', async () => {
    mocks.tearingDown = true;
    await expect(nativeRemoteCredential(1)).rejects.toThrow('account changed');
    expect(mocks.token).not.toHaveBeenCalled();
  });

  it('refuses a credential read that finishes for another account', async () => {
    const pending = Promise.withResolvers<string>();
    mocks.token.mockReturnValueOnce(pending.promise);
    const request = nativeRemoteCredential(1);
    mocks.epoch = 2;
    pending.resolve('new-account-token');
    await expect(request).rejects.toThrow('account changed');
  });

  it('fences an account change during refresh', async () => {
    const pending = Promise.withResolvers<{ kind: 'ok' }>();
    mocks.expiresAtMs = Date.now();
    mocks.refresh.mockReturnValueOnce(pending.promise);
    const request = nativeRemoteCredential(1);
    await vi.waitFor(() => {
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });
    mocks.epoch = 2;
    pending.resolve({ kind: 'ok' });
    await expect(request).rejects.toThrow('account changed');
    expect(mocks.token).toHaveBeenCalledTimes(1);
  });

  it('refuses an absent credential', async () => {
    mocks.token.mockResolvedValueOnce(null);
    await expect(nativeRemoteCredential(1)).rejects.toThrow('requires sign-in');
  });

  it('sends the Session Sync token and no legacy credential when hosted sign-in is selected', async () => {
    mocks.hosted = true;
    mocks.expiresAtMs = Date.now() + 1000;
    await expect(nativeRemoteCredential(1)).resolves.toBe('session-sync-credential');
    expect(mocks.sessionSync).toHaveBeenCalledExactlyOnceWith(1);
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('serves the incumbent before reconnect and the managed grant after the owner changes', async () => {
    mocks.guided = true;
    mocks.hosted = true;
    setActiveToken('fixture-incumbent', null);
    await expect(nativeRemoteCredential(1)).resolves.toBe('native-device-token');
    expect(mocks.sessionSync).not.toHaveBeenCalled();
    clearActiveToken();
    mocks.epoch = 2;
    await expect(nativeRemoteCredential(2)).resolves.toBe('session-sync-credential');
  });

  it('relays a Session Sync refusal instead of falling back to the legacy credential', async () => {
    mocks.hosted = true;
    mocks.sessionSync.mockRejectedValueOnce(new Error('resource_not_available'));
    await expect(nativeRemoteCredential(1)).rejects.toThrow('resource_not_available');
    expect(mocks.token).not.toHaveBeenCalled();
  });

  it('fences an account change while the hosted credential resolves', async () => {
    mocks.hosted = true;
    const pending = Promise.withResolvers<string>();
    mocks.sessionSync.mockReturnValueOnce(pending.promise);
    const request = nativeRemoteCredential(1);
    mocks.epoch = 2;
    pending.resolve('session-sync-credential');
    await expect(request).rejects.toThrow('account changed');
  });
});
