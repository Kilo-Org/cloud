import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { _setScopeStoreForTests } from '@/lib/glanceable/scope';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import { _setStoredContextReaderForTests, readStoredContext } from './session-stored-context';

const mocks = vi.hoisted(() => ({
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
  hasStoredMobileGrant: vi.fn<() => Promise<boolean | undefined>>(),
}));

vi.mock('@/lib/auth/uts-session', () => ({
  hasStoredMobileGrant: mocks.hasStoredMobileGrant,
}));

const keychain = { getItemAsync: mocks.getItemAsync };

function answers(
  values: Readonly<Record<string, string | null>> = {},
  { upgraded = true }: { upgraded?: boolean } = {}
): void {
  mocks.getItemAsync.mockImplementation((key: string) => {
    if (key === WIDGET_STORE_CLASS_MARKER.key) {
      return Promise.resolve(upgraded ? WIDGET_STORE_CLASS_MARKER.value : null);
    }
    return Promise.resolve(values[key] ?? null);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getItemAsync.mockReset();
  mocks.hasStoredMobileGrant.mockReset();
  _setStoredContextReaderForTests(null);
  _setScopeStoreForTests(keychain);
  mocks.hasStoredMobileGrant.mockResolvedValue(true);
});

afterEach(() => {
  _setStoredContextReaderForTests(null);
  _setScopeStoreForTests(null);
  setProtectedDataAvailable(true);
});

describe('readStoredContext', () => {
  it('starts the scope and grant reads before any of them settles', async () => {
    const userId = Promise.withResolvers<string | null>();
    const grant = Promise.withResolvers<boolean | undefined>();
    mocks.getItemAsync.mockImplementation((key: string) => {
      if (key === ACTIVE_USER_ID_KEY) {
        return userId.promise;
      }
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.resolve('org-1');
      }
      return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
    });
    mocks.hasStoredMobileGrant.mockReturnValue(grant.promise);

    const result = readStoredContext();
    await vi.waitFor(() => {
      expect(mocks.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
      expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
      expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
    });

    userId.resolve('user-1');
    grant.resolve(true);

    await expect(result).resolves.toEqual({ userId: 'user-1', organizationId: 'org-1' });
  });

  it('returns signed out when the user is absent and the grant is gone', async () => {
    answers();
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toBeNull();
  });

  it('returns signed out when the user is absent even if the organization read rejects', async () => {
    mocks.getItemAsync.mockImplementation((key: string) => {
      if (key === ACTIVE_USER_ID_KEY) {
        return Promise.resolve(null);
      }
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
      }
      return Promise.reject(new Error('organization read failed'));
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toBeNull();
  });

  it('keeps the cards when the user is absent but a grant is stored', async () => {
    answers();
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('keeps the cards when the user is absent and the grant read is unknown', async () => {
    answers();
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('returns unavailable when the user read rejects', async () => {
    mocks.getItemAsync.mockImplementation((key: string) =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.reject(new Error('user read failed'))
        : Promise.resolve('org-1')
    );

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('returns unavailable when a signed-in user organization read rejects', async () => {
    mocks.getItemAsync.mockImplementation((key: string) =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.resolve('user-1')
        : Promise.reject(new Error('organization read failed'))
    );

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('returns signed out when a stale hint outlived its grant', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toBeNull();
  });

  it('returns unavailable while protected data is available and the grant cannot be read', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('keeps a known scope when the device is locked and the grant cannot be read', async () => {
    setProtectedDataAvailable(false);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it('maps the personal marker and an absent organization to a null organization', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'personal' });

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: null,
    });

    answers({ [ACTIVE_USER_ID_KEY]: 'user-1' });

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: null,
    });
  });

  it('passes through a stored organization id', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it('does not trust an unwritten class marker for an absent hint', async () => {
    answers({}, { upgraded: false });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('uses the injected reader without loading the secure store', async () => {
    _setStoredContextReaderForTests(() => ({ userId: 'user-2', organizationId: null }));

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-2',
      organizationId: null,
    });
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();
  });
});
