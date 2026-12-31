import type * as ReactQuery from '@tanstack/react-query';
import type * as React from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kvStore = new Map<string, string>();
const kvMock = vi.hoisted(() => ({
  getItem: vi.fn((_scope: string, _k: string): Promise<string | null> => Promise.resolve(null)),
  setItem: vi.fn((_scope: string, _k: string, _v: string): Promise<void> =>
    Promise.resolve(undefined)
  ),
  clearScope: vi.fn((_scope: string): Promise<void> => Promise.resolve(undefined)),
}));
vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

/* eslint-disable import/first */
import {
  clearUserSessionTitles,
  namedSessionTitle,
} from '@/components/agents/session-detail-rename-state';
import {
  __flushUserSessionTitlesWritesForTests,
  __resetUserSessionTitlesForTests,
  getUserSessionTitle,
} from '@/components/agents/session-user-titles';
import {
  makeTestQueryClient,
  seedMutationSessions,
} from '@/lib/active-sessions-live-sync.test-helpers';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { setTrpcUnauthorizedHandler } from '@/lib/auth/trpc-unauthorized';
import { USER_SESSION_TITLES_KEY } from '@/lib/storage-keys';
import { useSessionMutations } from './use-session-mutations';
/* eslint-enable import/first */

type Input = { session_id: string; title?: string };
type MutationOptions = ReactQuery.MutationOptions<unknown, Error, Input>;
let client = makeTestQueryClient();
const rpc = { rename: vi.fn(), delete: vi.fn() };
let renameMutationFn: MutationOptions['mutationFn'] = rpc.rename;
const messages: string[] = [];
const settled: (() => void)[] = [];
const listKey = [['cliSessionsV2', 'list'], { type: 'infinite' }] as const;
const activeFilter = { queryKey: [['activeSessions', 'list']] };

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let settle: { resolve: (value: T) => void; reject: (error: Error) => void } | undefined =
    undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = { resolve, reject };
  });
  return {
    promise,
    resolve: value => settle?.resolve(value),
    reject: error => settle?.reject(error),
  };
}

// This suite calls the hook directly, outside a renderer, so its React hooks
// must be inert. `useCallback` is a real React hook; run it as identity, the
// same contract the react-query mocks below rely on.
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useCallback: vi.fn(<T extends (...args: never[]) => unknown>(fn: T) => fn),
  };
});

// Execute the real rename mutation so the hook's optimistic write and its
// recording of the user's title both run.
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQueryClient: () => client,
    useMutation: (options: MutationOptions) => {
      const owner = client;
      return {
        mutateAsync: async (input: Input) => {
          const result = await owner.getMutationCache().build(owner, options).execute(input);
          return result;
        },
      };
    },
  };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      list: { infiniteQueryKey: () => listKey },
      rename: {
        mutationOptions: (options: MutationOptions) => ({
          ...options,
          mutationFn: renameMutationFn,
        }),
      },
      delete: {
        mutationOptions: (options: MutationOptions) => ({ ...options, mutationFn: rpc.delete }),
      },
    },
    activeSessions: { list: { pathFilter: () => activeFilter } },
  }),
}));
vi.mock('@/lib/agent-session-cache', () => ({
  invalidateAgentSessionQueries: async (owner: ReactQuery.QueryClient) => {
    await owner.invalidateQueries();
  },
}));
vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: (run: () => void) => {
    settled.push(run);
  },
}));
vi.mock('@/lib/a11y/announcing-toast', () => {
  const record = (message: string) => {
    messages.push(message);
  };
  return { announcingToast: { error: record, success: record } };
});

afterAll(
  setTrpcUnauthorizedHandler(() => {
    setSignOutActive(true);
  })
);
function storedBlob(): string | undefined {
  return kvStore.get(`${USER_SESSION_TITLES_KEY}\u0000entries`);
}

beforeEach(() => {
  setSignOutActive(false);
  client = makeTestQueryClient();
  renameMutationFn = rpc.rename.mockReset().mockResolvedValue(undefined);
  rpc.delete.mockReset().mockResolvedValue(undefined);
  messages.length = 0;
  settled.length = 0;
  seedMutationSessions(client, listKey);
  kvStore.clear();
  __resetUserSessionTitlesForTests();
  kvMock.getItem.mockImplementation((scope, k) =>
    Promise.resolve(kvStore.get(`${scope}\u0000${k}`) ?? null)
  );
  kvMock.setItem.mockImplementation((scope, k, v) => {
    kvStore.set(`${scope}\u0000${k}`, v);
    return Promise.resolve();
  });
  kvMock.clearScope.mockImplementation(scope => {
    for (const key of kvStore.keys()) {
      if (key.startsWith(`${scope}\u0000`)) {
        kvStore.delete(key);
      }
    }
    return Promise.resolve();
  });
});
afterEach(async () => {
  await __flushUserSessionTitlesWritesForTests();
  client.clear();
  setSignOutActive(false);
  clearUserSessionTitles();
  await __flushUserSessionTitlesWritesForTests();
});

describe('useSessionMutations user rename titles', () => {
  it('does not hide a user-chosen title that matches the backend placeholder', async () => {
    // The rename API accepts any nonblank title, so the user may pick one that
    // matches the backend's placeholder shape. The rename records it, so the
    // header and rows show it instead of the localized unnamed label.
    const chosen = 'New session - 2026-09-22T02:05:22.778Z';
    await useSessionMutations().renameSessionAsync('s1', chosen);
    expect(namedSessionTitle(chosen, 's1')).toBe(chosen);
    expect(namedSessionTitle(chosen, 's2')).toBeUndefined();
  });

  it('rolls back the recorded title when the rename is rejected', async () => {
    const chosen = 'New session - 2026-09-22T02:05:22.778Z';
    rpc.rename.mockRejectedValueOnce(new Error('rename rejected'));

    await expect(useSessionMutations().renameSessionAsync('s1', chosen)).rejects.toThrow(
      'rename rejected'
    );
    await __flushUserSessionTitlesWritesForTests();

    expect(namedSessionTitle(chosen, 's1')).toBeUndefined();
    expect(getUserSessionTitle('s1')).toBeUndefined();
    expect(storedBlob() ?? '[]').not.toContain(chosen);
  });

  it('restores the previously recorded title when a later rename is rejected', async () => {
    const previous = 'New session - 2020-01-01T00:00:00.000Z';
    const rejected = 'New session - 2026-09-22T02:05:22.778Z';
    await useSessionMutations().renameSessionAsync('s1', previous);
    rpc.rename.mockRejectedValueOnce(new Error('rename rejected'));

    await expect(useSessionMutations().renameSessionAsync('s1', rejected)).rejects.toThrow(
      'rename rejected'
    );
    await __flushUserSessionTitlesWritesForTests();

    expect(namedSessionTitle(previous, 's1')).toBe(previous);
    expect(namedSessionTitle(rejected, 's1')).toBeUndefined();
    expect(storedBlob() ?? '[]').toContain(previous);
    expect(storedBlob() ?? '[]').not.toContain(rejected);
  });

  it('keeps a queued successful rename when the earlier overlapping rename rejects', async () => {
    const rejected = 'New session - 2026-09-22T02:05:22.778Z';
    const accepted = 'New session - 2026-09-23T02:05:22.778Z';
    const first = deferred<undefined>();
    const second = deferred<undefined>();
    rpc.rename.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const mutations = useSessionMutations();

    const firstRun = expect(mutations.renameSessionAsync('s1', rejected)).rejects.toThrow(
      'rename rejected'
    );
    const secondRun = mutations.renameSessionAsync('s1', accepted);
    await vi.waitFor(() => {
      expect(rpc.rename).toHaveBeenCalledTimes(1);
    });
    first.reject(new Error('rename rejected'));
    await firstRun;
    await vi.waitFor(() => {
      expect(rpc.rename).toHaveBeenCalledTimes(2);
    });
    second.resolve(undefined);
    await secondRun;
    await __flushUserSessionTitlesWritesForTests();

    expect(getUserSessionTitle('s1')).toBe(accepted);
    expect(storedBlob() ?? '[]').toContain(accepted);
    expect(storedBlob() ?? '[]').not.toContain(rejected);
  });

  it('restores the confirmed title when an overlapping later rename rejects', async () => {
    const accepted = 'New session - 2026-09-22T02:05:22.778Z';
    const rejected = 'New session - 2026-09-23T02:05:22.778Z';
    const first = deferred<undefined>();
    const second = deferred<undefined>();
    rpc.rename.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const mutations = useSessionMutations();

    const firstRun = mutations.renameSessionAsync('s1', accepted);
    const secondRun = expect(mutations.renameSessionAsync('s1', rejected)).rejects.toThrow(
      'rename rejected'
    );
    await vi.waitFor(() => {
      expect(rpc.rename).toHaveBeenCalledTimes(1);
    });
    first.resolve(undefined);
    await firstRun;
    await vi.waitFor(() => {
      expect(rpc.rename).toHaveBeenCalledTimes(2);
    });
    second.reject(new Error('rename rejected'));
    await secondRun;
    await __flushUserSessionTitlesWritesForTests();

    expect(getUserSessionTitle('s1')).toBe(accepted);
    expect(storedBlob() ?? '[]').toContain(accepted);
    expect(storedBlob() ?? '[]').not.toContain(rejected);
  });
});
