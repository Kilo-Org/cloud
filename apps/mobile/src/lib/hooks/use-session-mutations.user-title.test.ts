import type * as ReactQuery from '@tanstack/react-query';
import type * as React from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearUserSessionTitles,
  namedSessionTitle,
} from '@/components/agents/session-detail-rename-state';
import {
  deferred,
  makeTestQueryClient,
  mutationStoredTitles,
  seedMutationSessions,
} from '@/lib/active-sessions-live-sync.test-helpers';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { setTrpcUnauthorizedHandler } from '@/lib/auth/trpc-unauthorized';
import { useSessionMutations } from './use-session-mutations';

type Input = { session_id: string; title?: string };
type MutationOptions = ReactQuery.MutationOptions<unknown, Error, Input>;
let client = makeTestQueryClient();
const rpc = { rename: vi.fn(), delete: vi.fn() };
let renameMutationFn: MutationOptions['mutationFn'] = rpc.rename;
const messages: string[] = [];
const settled: (() => void)[] = [];
const listKey = [['cliSessionsV2', 'list'], { type: 'infinite' }] as const;
const activeFilter = { queryKey: [['activeSessions', 'list']] };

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
beforeEach(() => {
  setSignOutActive(false);
  client = makeTestQueryClient();
  renameMutationFn = rpc.rename.mockReset().mockResolvedValue(undefined);
  rpc.delete.mockReset().mockResolvedValue(undefined);
  messages.length = 0;
  settled.length = 0;
  seedMutationSessions(client, listKey);
});
afterEach(() => {
  client.clear();
  setSignOutActive(false);
  clearUserSessionTitles();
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

  it('keeps a placeholder-shaped optimistic title visible while the rename is in flight', async () => {
    const chosen = 'New session - 2026-09-22T02:05:22.778Z';
    const request = deferred<undefined>();
    rpc.rename.mockReturnValue(request.promise);
    const pending = useSessionMutations().renameSessionAsync('s1', chosen);
    await vi.waitFor(() => {
      expect(mutationStoredTitles(client, listKey)).toEqual([chosen, 'Other']);
      expect(namedSessionTitle(chosen, 's1')).toBe(chosen);
    });
    expect(namedSessionTitle(chosen, 's2')).toBeUndefined();
    request.resolve(undefined);
    await pending;
    expect(namedSessionTitle(chosen, 's1')).toBe(chosen);
  });

  it('does not record a rejected rename title and preserves the previous one', async () => {
    const confirmed = 'New session - 2026-09-22T02:05:22.778Z';
    const attempted = 'New session - 2026-09-22T03:05:22.778Z';
    const { renameSessionAsync } = useSessionMutations();
    await renameSessionAsync('s1', confirmed);
    expect(namedSessionTitle(confirmed, 's1')).toBe(confirmed);

    const request = deferred<undefined>();
    rpc.rename.mockReturnValue(request.promise);
    const rejection = expect(renameSessionAsync('s1', attempted)).rejects.toThrow(
      'rename rejected'
    );
    await vi.waitFor(() => {
      expect(mutationStoredTitles(client, listKey)).toEqual([attempted, 'Other']);
      expect(namedSessionTitle(attempted, 's1')).toBe(attempted);
    });
    request.reject(new Error('rename rejected'));
    await rejection;
    expect(namedSessionTitle(confirmed, 's1')).toBe(confirmed);
    expect(namedSessionTitle(attempted, 's1')).toBeUndefined();
  });
});
