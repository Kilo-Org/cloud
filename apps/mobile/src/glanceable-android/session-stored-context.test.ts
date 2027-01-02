import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetWidgetStoreClassCacheForTests,
  WIDGET_STORE_CLASS_MARKER,
} from '@/lib/auth/secure-store-gated';
import { _setScopeStoreForTests } from '@/lib/glanceable/scope';
import { PERSONAL_ORGANIZATION_SELECTION_MARKER } from '@/lib/organization-selection-value';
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

const getItemAsync = mocks.getItemAsync;
const keychain = { getItemAsync };

/** Answer stored hints with the class marker present unless a test models an unproven absence. */
function answers(
  values: Readonly<Record<string, string | null>> = {},
  { upgraded = true }: { upgraded?: boolean } = {}
): void {
  getItemAsync.mockImplementation(key => {
    if (key === WIDGET_STORE_CLASS_MARKER.key) {
      return Promise.resolve(upgraded ? WIDGET_STORE_CLASS_MARKER.value : null);
    }
    return Promise.resolve(values[key] ?? null);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetWidgetStoreClassCacheForTests();
  mocks.getItemAsync.mockReset();
  mocks.hasStoredMobileGrant.mockReset();
  _setStoredContextReaderForTests(null);
  _setScopeStoreForTests(keychain);
  mocks.hasStoredMobileGrant.mockResolvedValue(false);
  setProtectedDataAvailable(true);
});

afterEach(() => {
  _setStoredContextReaderForTests(null);
  _setScopeStoreForTests(null);
  setProtectedDataAvailable(true);
});

describe('readStoredContext', () => {
  it('starts the identity and grant reads before any of them settles', async () => {
    const user = Promise.withResolvers<string | null>();
    const organization = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY ? user.promise : organization.promise
    );
    const grant = Promise.withResolvers<boolean | undefined>();
    mocks.hasStoredMobileGrant.mockReturnValue(grant.promise);

    const result = readStoredContext();

    await vi.waitFor(() => {
      expect(getItemAsync).toHaveBeenCalledTimes(2);
      expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
    });
    expect(getItemAsync.mock.calls.map(([key]) => key)).toEqual([
      ACTIVE_USER_ID_KEY,
      ORGANIZATION_STORAGE_KEY,
    ]);

    user.resolve('user-1');
    organization.resolve('org-1');
    grant.resolve(true);

    await expect(result).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: 'org-1' },
    });
  });

  it('returns signed out when the user is absent and no grant is stored even if the organization read rejects', async () => {
    getItemAsync.mockImplementation(key => {
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
      }
      return key === ACTIVE_USER_ID_KEY
        ? Promise.resolve(null)
        : Promise.reject(new Error('organization read failed'));
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toEqual({ kind: 'signedOut' });
  });

  it('keeps an unnamed but signed-in keychain as unavailable', async () => {
    answers();
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('keeps an unnamed keychain as unavailable when the grant read is unknown', async () => {
    answers();
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('returns signed out for a readable hint once the stored grant is revoked', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toEqual({ kind: 'signedOut' });
  });

  it('returns unavailable for an unknown grant while protected data is available', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('returns unavailable when the grant read rejects', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockRejectedValue(new Error('grant read failed'));

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('keeps a locked device with lock-readable hints as an account when the grant is unknown', async () => {
    setProtectedDataAvailable(false);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await expect(readStoredContext()).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: 'org-1' },
    });
  });

  it('treats an unproven absent hint as unavailable even when no grant is stored', async () => {
    answers({}, { upgraded: false });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('returns unavailable when the user read rejects', async () => {
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.reject(new Error('user read failed'))
        : Promise.resolve('org-1')
    );

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('returns unavailable when a signed-in user organization read rejects', async () => {
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.resolve('user-1')
        : Promise.reject(new Error('organization read failed'))
    );

    await expect(readStoredContext()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('maps the personal marker and an absent organization to a null organization', async () => {
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
    answers({
      [ACTIVE_USER_ID_KEY]: 'user-1',
      [ORGANIZATION_STORAGE_KEY]: PERSONAL_ORGANIZATION_SELECTION_MARKER,
    });

    await expect(readStoredContext()).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: null },
    });

    answers({ [ACTIVE_USER_ID_KEY]: 'user-1' });

    await expect(readStoredContext()).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: null },
    });
  });

  it('passes through a stored organization id', async () => {
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-1' });

    await expect(readStoredContext()).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: 'org-1' },
    });
  });

  it('uses the injected reader without loading the secure store', async () => {
    _setStoredContextReaderForTests(() => ({
      kind: 'account',
      ctx: { userId: 'user-2', organizationId: null },
    }));

    await expect(readStoredContext()).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'user-2', organizationId: null },
    });
    expect(getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();
  });
});
