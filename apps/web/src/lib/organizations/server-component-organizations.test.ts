import type { AsyncLocalStorage as AsyncLocalStorageType } from 'node:async_hooks';
import type * as React from 'react';
import {
  getRequestUserOrganizationsForSidebar,
  getRequestUserOrganizationsWithSeats,
} from './server-component-organizations';

type CacheStorage = Map<unknown, Map<string, unknown>>;

const mockGetUserOrganizationsWithSeats = jest.fn();
const mockGetUserOrganizationsForSidebar = jest.fn();

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof React;
  const { AsyncLocalStorage } = jest.requireActual('node:async_hooks') as {
    AsyncLocalStorage: typeof AsyncLocalStorageType;
  };
  const storage = new AsyncLocalStorage<CacheStorage>();
  return {
    ...actual,
    cache:
      <Args extends unknown[], Result>(fn: (...args: Args) => Result) =>
      (...args: Args): Result => {
        const cache = storage.getStore();
        if (!cache) return fn(...args);
        const key = JSON.stringify(args);
        const byFunction = cache.get(fn) ?? new Map<string, unknown>();
        if (byFunction.has(key)) return byFunction.get(key) as Result;
        const value = fn(...args);
        byFunction.set(key, value);
        cache.set(fn, byFunction);
        return value;
      },
    __cacheStorage: storage,
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getUserOrganizationsWithSeats: (...args: unknown[]) => mockGetUserOrganizationsWithSeats(...args),
  getUserOrganizationsForSidebar: (...args: unknown[]) =>
    mockGetUserOrganizationsForSidebar(...args),
}));

const reactMock = jest.requireMock('react') as {
  __cacheStorage: AsyncLocalStorageType<CacheStorage>;
};
const cacheStorage = reactMock.__cacheStorage;

function withinServerRender<T>(fn: () => Promise<T>): Promise<T> {
  return cacheStorage.run(new Map(), fn);
}

describe('getRequestUserOrganizationsWithSeats', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('deduplicates concurrent and sequential calls within one server render', async () => {
    const orgs = [{ organizationId: 'org-1' }];
    let resolveQuery!: (value: unknown) => void;
    mockGetUserOrganizationsWithSeats.mockReturnValueOnce(
      new Promise(resolve => {
        resolveQuery = resolve;
      })
    );

    await withinServerRender(async () => {
      const first = getRequestUserOrganizationsWithSeats('user-1');
      const concurrent = getRequestUserOrganizationsWithSeats('user-1');
      expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledTimes(1);

      resolveQuery(orgs);
      await expect(first).resolves.toBe(orgs);
      await expect(concurrent).resolves.toBe(orgs);

      const sequential = getRequestUserOrganizationsWithSeats('user-1');
      await expect(sequential).resolves.toBe(orgs);
      expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledTimes(1);
    });
  });

  it('shares an in-flight query with a page reading after the layout deadline', async () => {
    const orgs = [{ organizationId: 'org-1' }];
    let resolveQuery!: (value: unknown) => void;
    mockGetUserOrganizationsWithSeats.mockReturnValueOnce(
      new Promise(resolve => {
        resolveQuery = resolve;
      })
    );

    await withinServerRender(async () => {
      const layoutPrefetch = getRequestUserOrganizationsWithSeats('user-1');
      await Promise.race([layoutPrefetch, new Promise<void>(resolve => setTimeout(resolve, 0))]);

      const pageRead = getRequestUserOrganizationsWithSeats('user-1');
      expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledTimes(1);

      resolveQuery(orgs);
      await expect(pageRead).resolves.toBe(orgs);
      await expect(layoutPrefetch).resolves.toBe(orgs);
    });
  });

  it('keeps users, renders, and non-render calls isolated', async () => {
    mockGetUserOrganizationsWithSeats.mockResolvedValue([{ organizationId: 'org-1' }]);

    await withinServerRender(async () => {
      await getRequestUserOrganizationsWithSeats('user-1');
      await getRequestUserOrganizationsWithSeats('user-2');
    });
    expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledTimes(2);

    await withinServerRender(async () => {
      await getRequestUserOrganizationsWithSeats('user-1');
    });
    expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledTimes(3);

    await getRequestUserOrganizationsWithSeats('user-1');
    await getRequestUserOrganizationsWithSeats('user-1');
    expect(mockGetUserOrganizationsWithSeats).toHaveBeenCalledTimes(5);
  });
});

describe('getRequestUserOrganizationsForSidebar', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('deduplicates concurrent and sequential calls within one server render', async () => {
    const organizations = [{ organizationId: 'org-1', organizationName: 'Acme', role: 'owner' }];
    let resolveQuery!: (value: unknown) => void;
    mockGetUserOrganizationsForSidebar.mockReturnValueOnce(
      new Promise(resolve => {
        resolveQuery = resolve;
      })
    );

    await withinServerRender(async () => {
      const first = getRequestUserOrganizationsForSidebar('user-1');
      const concurrent = getRequestUserOrganizationsForSidebar('user-1');
      expect(mockGetUserOrganizationsForSidebar).toHaveBeenCalledTimes(1);

      resolveQuery(organizations);
      await expect(first).resolves.toBe(organizations);
      await expect(concurrent).resolves.toBe(organizations);

      const sequential = getRequestUserOrganizationsForSidebar('user-1');
      await expect(sequential).resolves.toBe(organizations);
      expect(mockGetUserOrganizationsForSidebar).toHaveBeenCalledTimes(1);
    });
  });

  it('shares an in-flight query with a page reading after the layout deadline', async () => {
    const organizations = [{ organizationId: 'org-1', organizationName: 'Acme', role: 'owner' }];
    let resolveQuery!: (value: unknown) => void;
    mockGetUserOrganizationsForSidebar.mockReturnValueOnce(
      new Promise(resolve => {
        resolveQuery = resolve;
      })
    );

    await withinServerRender(async () => {
      const layoutPrefetch = getRequestUserOrganizationsForSidebar('user-1');
      await Promise.race([layoutPrefetch, new Promise<void>(resolve => setTimeout(resolve, 0))]);

      const pageRead = getRequestUserOrganizationsForSidebar('user-1');
      expect(mockGetUserOrganizationsForSidebar).toHaveBeenCalledTimes(1);

      resolveQuery(organizations);
      await expect(pageRead).resolves.toBe(organizations);
      await expect(layoutPrefetch).resolves.toBe(organizations);
    });
  });

  it('keeps users, renders, and non-render calls isolated', async () => {
    mockGetUserOrganizationsForSidebar.mockResolvedValue([
      { organizationId: 'org-1', organizationName: 'Acme', role: 'owner' },
    ]);

    await withinServerRender(async () => {
      await getRequestUserOrganizationsForSidebar('user-1');
      await getRequestUserOrganizationsForSidebar('user-2');
    });
    expect(mockGetUserOrganizationsForSidebar).toHaveBeenCalledTimes(2);

    await withinServerRender(async () => {
      await getRequestUserOrganizationsForSidebar('user-1');
    });
    expect(mockGetUserOrganizationsForSidebar).toHaveBeenCalledTimes(3);

    await getRequestUserOrganizationsForSidebar('user-1');
    await getRequestUserOrganizationsForSidebar('user-1');
    expect(mockGetUserOrganizationsForSidebar).toHaveBeenCalledTimes(5);
  });
});
