import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import { _setStoredContextReaderForTests, readStoredContext } from './session-stored-context';

const secureStoreMock = vi.hoisted(() => ({
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
}));
vi.mock('@/lib/auth/secure-store', () => secureStoreMock);

const getItemAsync = secureStoreMock.getItemAsync;

const NodeModule = process.getBuiltinModule('module') as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
let originalLoad: typeof NodeModule._load = NodeModule._load;

function isSecureStoreRequest(request: string): boolean {
  return (
    request === '@/lib/auth/secure-store' ||
    /(?:^|\/)lib\/auth\/secure-store(?:\.ts)?$/.test(request)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  _setStoredContextReaderForTests(null);
  originalLoad = NodeModule._load.bind(NodeModule);
  NodeModule._load = (request, parent, isMain) =>
    isSecureStoreRequest(request) ? secureStoreMock : originalLoad(request, parent, isMain);
});

afterEach(() => {
  _setStoredContextReaderForTests(null);
  NodeModule._load = originalLoad;
});

describe('readStoredContext', () => {
  it('starts the user and organization reads before either settles', async () => {
    const user = Promise.withResolvers<string | null>();
    const organization = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY ? user.promise : organization.promise
    );

    const result = readStoredContext();

    expect(getItemAsync.mock.calls.map(([key]) => key)).toEqual([
      ACTIVE_USER_ID_KEY,
      ORGANIZATION_STORAGE_KEY,
    ]);

    user.resolve('user-1');
    organization.resolve('org-1');

    await expect(result).resolves.toEqual({ userId: 'user-1', organizationId: 'org-1' });
  });

  it('returns signed out when the user is absent even if the organization read rejects', async () => {
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.resolve(null)
        : Promise.reject(new Error('organization read failed'))
    );

    await expect(readStoredContext()).resolves.toBeNull();
  });

  it('returns unavailable when the user read rejects', async () => {
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.reject(new Error('user read failed'))
        : Promise.resolve('org-1')
    );

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('returns unavailable when a signed-in user organization read rejects', async () => {
    getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.resolve('user-1')
        : Promise.reject(new Error('organization read failed'))
    );

    await expect(readStoredContext()).resolves.toBe('unavailable');
  });

  it('maps the personal marker and an absent organization to a null organization', async () => {
    getItemAsync.mockResolvedValueOnce('user-1').mockResolvedValueOnce('personal');

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: null,
    });

    getItemAsync.mockResolvedValueOnce('user-1').mockResolvedValueOnce(null);

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: null,
    });
  });

  it('passes through a stored organization id', async () => {
    getItemAsync.mockResolvedValueOnce('user-1').mockResolvedValueOnce('org-1');

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it('uses the injected reader without loading the secure store', async () => {
    _setStoredContextReaderForTests(() => ({ userId: 'user-2', organizationId: null }));

    await expect(readStoredContext()).resolves.toEqual({
      userId: 'user-2',
      organizationId: null,
    });
    expect(getItemAsync).not.toHaveBeenCalled();
  });
});
