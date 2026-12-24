import { type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { useGitHubReposRefresh } from '@/lib/use-github-repos-refresh';
import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';

const { fetchRepositories } = vi.hoisted(() => ({
  fetchRepositories: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/app-shell-handoff', () => ({ appShellHandoffUrl: vi.fn() }));
vi.mock('@/lib/auth/trpc-unauthorized', () => ({ isExpectedAuthFailure: () => false }));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));
vi.mock('@/lib/trpc', () => {
  const listGitHubRepositories = {
    queryKey: (input: { forceRefresh: boolean }) => ['repositories', input.forceRefresh],
    queryOptions: (input: { forceRefresh: boolean }) => ({
      queryKey: ['repositories', input.forceRefresh],
      queryFn: fetchRepositories,
    }),
  };
  const cloudAgentNext = { listGitHubRepositories };
  return { useTRPC: () => ({ cloudAgentNext, organizations: { cloudAgentNext } }) };
});

const PRIVATE_REPOSITORIES = { integrationInstalled: true, repositories: ['ada/private'] };
const VISIBLE_KEY = ['repositories', false];

let refresh: (() => Promise<void>) | null = null;

function Probe(): ReactNode {
  refresh = useGitHubReposRefresh({
    organizationId: undefined,
    integrationInstalled: true,
  }).refreshReposForceFresh;
  return null;
}

/** Starts one refresh, runs `during` while it is in flight, then lets it finish. */
async function refreshAcross(during: () => void) {
  const queryClient = createTestQueryClient();
  const response = Promise.withResolvers<unknown>();
  fetchRepositories.mockReturnValue(response.promise);
  const view = await renderWithProviders(<Probe />, { queryClient });
  await act(async () => {
    const refreshing = refresh?.();
    await vi.waitFor(() => {
      expect(fetchRepositories).toHaveBeenCalled();
    });
    during();
    response.resolve(PRIVATE_REPOSITORIES);
    await refreshing;
  });
  const visible = queryClient.getQueryData(VISIBLE_KEY);
  view.unmount();
  return visible;
}

beforeEach(() => {
  fetchRepositories.mockReset();
});

afterEach(() => {
  setSignOutActive(false);
});

it('publishes a refresh to the account that asked for it', async () => {
  await expect(refreshAcross(() => undefined)).resolves.toEqual(PRIVATE_REPOSITORIES);
});

it.each([
  ['the account changes', bumpAuthEpoch],
  [
    'a sign-out starts',
    () => {
      setSignOutActive(true);
    },
  ],
])('drops the repositories when %s while the refresh runs', async (_boundary, cross) => {
  await expect(refreshAcross(cross)).resolves.toBeUndefined();
});
