import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetWidgetStoreClassCacheForTests,
  WIDGET_STORE_CLASS_MARKER,
} from '@/lib/auth/secure-store-gated';
import { PERSONAL_ORGANIZATION_SELECTION_MARKER } from '@/lib/organization-selection-value';
import {
  readGatedOrganizationSelection,
  writeOrganizationSelection,
} from '@/lib/organization-selection-storage';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import {
  ACTIVE_USER_ID_KEY,
  ORGANIZATION_PERSONAL_STORAGE_KEY,
  ORGANIZATION_STORAGE_KEY,
} from '@/lib/storage-keys';

import {
  _setScopeStoreForTests,
  classifySessionRestoreScope,
  getActiveUserId,
  getSelectedOrganizationId,
  readSignedInScope,
  readStoredSessionRestoreScope,
} from './scope';

const mocks = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  hasStoredMobileGrant: vi.fn<() => Promise<boolean | undefined>>(),
  setAccountMetadata: vi.fn(),
  deleteAccountMetadata: vi.fn(),
}));

vi.mock('@/lib/auth/uts-session', () => ({
  hasStoredMobileGrant: mocks.hasStoredMobileGrant,
}));

vi.mock('@/lib/auth/account-metadata-write', () => ({
  setAccountMetadata: mocks.setAccountMetadata,
  deleteAccountMetadata: mocks.deleteAccountMetadata,
}));

// The store the hints are read through. Only the read is exercised here.
const keychain = { getItemAsync: mocks.getItemAsync };

/**
 * Answer the given items, with the class marker reading back the way an install
 * whose upgrade finished does. `upgraded: false` models the window before it, or
 * a closed keychain, where no `null` is trusted; a case that models a closed
 * keychain can also override the mock with a plain `null` for every key.
 */
function answers(
  values: Readonly<Record<string, string | null>> = {},
  { upgraded = true }: { upgraded?: boolean } = {}
): void {
  mocks.getItemAsync.mockImplementation((key: string) => {
    if (key === WIDGET_STORE_CLASS_MARKER.key) {
      return upgraded ? WIDGET_STORE_CLASS_MARKER.value : null;
    }
    return values[key] ?? null;
  });
}

beforeEach(() => {
  _resetWidgetStoreClassCacheForTests();
  mocks.getItemAsync.mockReset();
  mocks.hasStoredMobileGrant.mockReset();
  mocks.setAccountMetadata.mockReset();
  mocks.deleteAccountMetadata.mockReset();
  mocks.hasStoredMobileGrant.mockResolvedValue(true);
  mocks.setAccountMetadata.mockResolvedValue(undefined);
  mocks.deleteAccountMetadata.mockResolvedValue(undefined);
  _setScopeStoreForTests(keychain);
});

afterEach(() => {
  _setScopeStoreForTests(null);
  setProtectedDataAvailable(true);
});

describe('glanceable scope reads', () => {
  it('reads the selected organization from its storage key', async () => {
    answers({ [ORGANIZATION_STORAGE_KEY]: 'org-9' });

    await expect(getSelectedOrganizationId()).resolves.toBe('org-9');
    // The shared helper omits the options slot when the caller passes none.
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
  });

  it('reads the active user from its storage key', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'u1' });

    await expect(getActiveUserId()).resolves.toBe('u1');
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
  });

  it('decodes the Personal sentinel as no organization scope', async () => {
    answers({ [ORGANIZATION_STORAGE_KEY]: PERSONAL_ORGANIZATION_SELECTION_MARKER });

    await expect(getSelectedOrganizationId()).resolves.toBeNull();
  });

  it.each([
    ['organization', getSelectedOrganizationId, ORGANIZATION_STORAGE_KEY],
    ['user', getActiveUserId, ACTIVE_USER_ID_KEY],
  ] as const)('resolves the %s hint to null when the key is absent', async (_label, read, key) => {
    answers();

    await expect(read()).resolves.toBeNull();
    expect(mocks.getItemAsync).toHaveBeenCalledWith(key);
  });

  it.each([
    ['organization', getSelectedOrganizationId],
    ['user', getActiveUserId],
  ] as const)('resolves the %s hint to null when the read throws', async (_label, read) => {
    mocks.getItemAsync.mockRejectedValue(new Error('storage unavailable'));

    await expect(read()).resolves.toBeNull();
  });

  it('waits for an in-flight selection write before reading the organization', async () => {
    const stored = new Map<string, string>([[ORGANIZATION_STORAGE_KEY, 'org-old']]);
    const gate = Promise.withResolvers<undefined>();
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(
        key === WIDGET_STORE_CLASS_MARKER.key
          ? WIDGET_STORE_CLASS_MARKER.value
          : (stored.get(key) ?? null)
      )
    );
    mocks.setAccountMetadata.mockImplementation(async (key: string, value: string) => {
      await gate.promise;
      stored.set(key, value);
    });
    mocks.deleteAccountMetadata.mockImplementation((key: string) => {
      stored.delete(key);
      return Promise.resolve();
    });

    const write = writeOrganizationSelection('org-new', () => true);
    await vi.waitFor(() => {
      expect(mocks.setAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY, 'org-new');
    });
    const read = getSelectedOrganizationId();
    let result: string | null | undefined = undefined;
    const tracker = (async () => {
      result = await read;
    })();
    await Promise.resolve();
    expect(result).toBeUndefined();

    gate.resolve(undefined);
    await write;
    await tracker;
    expect(result).toBe('org-new');
  });

  it('waits for an in-flight selection write before reading the signed-in scope', async () => {
    const stored = new Map<string, string>([
      [ACTIVE_USER_ID_KEY, 'u1'],
      [ORGANIZATION_STORAGE_KEY, 'org-old'],
    ]);
    const gate = Promise.withResolvers<undefined>();
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(
        key === WIDGET_STORE_CLASS_MARKER.key
          ? WIDGET_STORE_CLASS_MARKER.value
          : (stored.get(key) ?? null)
      )
    );
    mocks.setAccountMetadata.mockImplementation(async (key: string, value: string) => {
      await gate.promise;
      stored.set(key, value);
    });
    mocks.deleteAccountMetadata.mockImplementation((key: string) => {
      stored.delete(key);
      return Promise.resolve();
    });

    const write = writeOrganizationSelection('org-new', () => true);
    await vi.waitFor(() => {
      expect(mocks.setAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY, 'org-new');
    });
    const read = readSignedInScope(keychain);
    gate.resolve(undefined);
    await write;
    await expect(read).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: 'org-new',
    });
  });
});

describe('readSignedInScope', () => {
  it('defaults to the shared widget scope store when no keychain is passed', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'u1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });

    await expect(readSignedInScope()).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: 'org-9',
    });
  });

  it('reads the user and organization hints concurrently', async () => {
    const keys = new Set([ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY]);
    const started = new Set<string>();
    let releaseReads: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releaseReads = resolve;
    });
    mocks.getItemAsync.mockImplementation(async (key: string) => {
      if (keys.has(key)) {
        started.add(key);
        await gate;
      }
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return WIDGET_STORE_CLASS_MARKER.value;
      }
      return key === ACTIVE_USER_ID_KEY ? 'u1' : 'org-9';
    });

    const scope = readSignedInScope(keychain);
    // Both hints are requested before either one can resolve.
    const startedBeforeRelease = [...started].sort();
    releaseReads();

    await expect(scope).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: 'org-9',
    });
    expect(startedBeforeRelease).toEqual([...keys].sort());
  });

  it('reads both hints with the screen locked', async () => {
    setProtectedDataAvailable(false);
    answers({ [ACTIVE_USER_ID_KEY]: 'u1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });

    await expect(readSignedInScope(keychain)).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: 'org-9',
    });
  });

  it('keeps a personal scope once the class upgrade has run', async () => {
    setProtectedDataAvailable(false);
    answers({ [ACTIVE_USER_ID_KEY]: 'u1' });

    await expect(readSignedInScope(keychain)).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: null,
    });
  });

  it('reads the Personal sentinel as a personal scope, not an organization id', async () => {
    setProtectedDataAvailable(false);
    answers({
      [ACTIVE_USER_ID_KEY]: 'u1',
      [ORGANIZATION_STORAGE_KEY]: PERSONAL_ORGANIZATION_SELECTION_MARKER,
    });

    await expect(readSignedInScope(keychain)).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: null,
    });
  });

  it('does not read the legacy Personal marker while the device is locked', async () => {
    setProtectedDataAvailable(false);
    mocks.getItemAsync.mockImplementation((key: string) => {
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
      }
      if (key === ACTIVE_USER_ID_KEY) {
        return Promise.resolve('u1');
      }
      if (key === ORGANIZATION_PERSONAL_STORAGE_KEY) {
        return Promise.reject(new Error('legacy marker is not lock-readable'));
      }
      return Promise.resolve(null);
    });

    await expect(readSignedInScope(keychain)).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: null,
    });
    expect(mocks.getItemAsync).not.toHaveBeenCalledWith(ORGANIZATION_PERSONAL_STORAGE_KEY);
  });

  it('keeps the legacy Personal marker readable while the device is unlocked', async () => {
    answers({
      [ACTIVE_USER_ID_KEY]: 'u1',
      [ORGANIZATION_PERSONAL_STORAGE_KEY]: PERSONAL_ORGANIZATION_SELECTION_MARKER,
    });

    await expect(readGatedOrganizationSelection(() => keychain)).resolves.toEqual({
      status: 'value',
      selection: { kind: 'personal' },
    });
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_PERSONAL_STORAGE_KEY);
  });

  it('does not read a null organization id as the personal scope before the upgrade', async () => {
    // The user id answers, so the device is readable, but the organization item
    // may still carry the old class and answer null while locked: that is not
    // the personal scope, it is an unproven one.
    setProtectedDataAvailable(false);
    answers({ [ACTIVE_USER_ID_KEY]: 'u1' }, { upgraded: false });

    await expect(readSignedInScope(keychain)).resolves.toEqual({ status: 'unavailable' });
  });

  it('reads an unanswered user id before the first unlock as unavailable, never signed out', async () => {
    setProtectedDataAvailable(false);
    // A closed keychain cannot answer the marker either, so the null proves nothing.
    mocks.getItemAsync.mockResolvedValue(null);

    await expect(readSignedInScope(keychain)).resolves.toEqual({ status: 'unavailable' });
    // The hint reader folds the same answer to null, which drops the work
    // instead of retiring the scope.
    await expect(getActiveUserId()).resolves.toBeNull();
  });

  it('reads a signed-out device as absent when the keychain answers', async () => {
    answers();

    await expect(readSignedInScope(keychain)).resolves.toEqual({ status: 'absent' });
  });

  it('reads the class marker at most once when both hints are null', async () => {
    answers();

    await expect(readSignedInScope(keychain)).resolves.toEqual({ status: 'absent' });
    expect(
      mocks.getItemAsync.mock.calls.filter(([key]) => key === WIDGET_STORE_CLASS_MARKER.key)
    ).toHaveLength(1);
  });

  it('reads the class marker at most once when the first null hint settles before the second', async () => {
    const markerRead = Promise.withResolvers<string | null>();
    const organizationRead = Promise.withResolvers<string | null>();
    mocks.getItemAsync.mockImplementation((key: string) => {
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return markerRead.promise;
      }
      if (key === ORGANIZATION_STORAGE_KEY) {
        return organizationRead.promise;
      }
      return Promise.resolve(null);
    });

    const scope = readSignedInScope(keychain);
    for (let index = 0; index < 10; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- flush the user read and its negative marker check before the second hint resolves
      await Promise.resolve();
    }
    markerRead.resolve(null);
    for (let index = 0; index < 10; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- let the first marker check settle while the organization read is pending
      await Promise.resolve();
    }
    organizationRead.resolve(null);

    await expect(scope).resolves.toEqual({ status: 'unavailable' });
    expect(
      mocks.getItemAsync.mock.calls.filter(([key]) => key === WIDGET_STORE_CLASS_MARKER.key)
    ).toHaveLength(1);
  });

  it('reads the class marker at most once when both hints are unproven', async () => {
    answers({}, { upgraded: false });

    await expect(readSignedInScope(keychain)).resolves.toEqual({ status: 'unavailable' });
    expect(
      mocks.getItemAsync.mock.calls.filter(([key]) => key === WIDGET_STORE_CLASS_MARKER.key)
    ).toHaveLength(1);
  });

  it('does not read the class marker when both hints are present', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'u1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });

    await expect(readSignedInScope(keychain)).resolves.toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: 'org-9',
    });
    expect(
      mocks.getItemAsync.mock.calls.filter(([key]) => key === WIDGET_STORE_CLASS_MARKER.key)
    ).toHaveLength(0);
  });
});

describe('classifySessionRestoreScope', () => {
  it('keeps a signed-in account when the grant is stored', () => {
    expect(
      classifySessionRestoreScope({ status: 'known', userId: 'u1', organizationId: 'org-9' }, true)
    ).toEqual({ kind: 'account', ctx: { userId: 'u1', organizationId: 'org-9' } });
  });

  it('treats a missing grant as a sign-out for both an absent and a readable hint', () => {
    expect(classifySessionRestoreScope({ status: 'absent' }, false)).toEqual({ kind: 'signedOut' });
    expect(
      classifySessionRestoreScope({ status: 'known', userId: 'u1', organizationId: null }, false)
    ).toEqual({ kind: 'signedOut' });
  });

  it('keeps an absent hint with a stored or unknown grant as unreadable', () => {
    expect(classifySessionRestoreScope({ status: 'absent' }, true)).toEqual({ kind: 'unreadable' });
    expect(classifySessionRestoreScope({ status: 'absent' }, undefined)).toEqual({
      kind: 'unreadable',
    });
  });

  it('keeps a signed-in hint with an unknown grant as unreadable while protected data is available', () => {
    expect(
      classifySessionRestoreScope(
        { status: 'known', userId: 'u1', organizationId: null },
        undefined
      )
    ).toEqual({ kind: 'unreadable' });
  });

  it('keeps a signed-in hint with an unknown grant as an account on a locked device', () => {
    setProtectedDataAvailable(false);
    expect(
      classifySessionRestoreScope(
        { status: 'known', userId: 'u1', organizationId: 'org-9' },
        undefined
      )
    ).toEqual({ kind: 'account', ctx: { userId: 'u1', organizationId: 'org-9' } });
  });

  it('reads an unreadable identity hint as unreadable regardless of the grant', () => {
    expect(classifySessionRestoreScope({ status: 'unavailable' }, false)).toEqual({
      kind: 'unreadable',
    });
    expect(classifySessionRestoreScope({ status: 'unavailable' }, true)).toEqual({
      kind: 'unreadable',
    });
  });
});

describe('readStoredSessionRestoreScope', () => {
  it('reads the identity hints and stored grant in parallel and classifies them', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'u1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await expect(readStoredSessionRestoreScope()).resolves.toEqual({
      kind: 'account',
      ctx: { userId: 'u1', organizationId: 'org-9' },
    });
    expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('classifies a signed-out device once the stored grant is gone', async () => {
    answers();
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await expect(readStoredSessionRestoreScope()).resolves.toEqual({ kind: 'signedOut' });
  });

  it('reports unreadable when the grant read rejects', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'u1' });
    mocks.hasStoredMobileGrant.mockRejectedValue(new Error('grant read failed'));

    await expect(readStoredSessionRestoreScope()).resolves.toEqual({ kind: 'unreadable' });
  });
});
