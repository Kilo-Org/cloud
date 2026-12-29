import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { useRecentStackedWorkspaces } from './use-stacked-workspace-source';

const listQuery = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cliSessionsV2: { list: { query: listQuery } },
    cloudAgentNext: { getStackedWorkspaceSource: { query: vi.fn() } },
  },
}));

const WORKTREE_ONE = 'worktree_00000000-0000-4000-8000-000000000001';

function Probe() {
  const { candidates, isLoading } = useRecentStackedWorkspaces({ enabled: true });
  return createElement('StackedWorkspaceProbe', { candidates, isLoading });
}

describe('useRecentStackedWorkspaces', () => {
  it('keeps the raw cliSessionsV2.list payload in cache while exposing candidates', async () => {
    const payload = {
      cliSessions: [
        {
          session_id: 'session-1',
          cloud_agent_worktree_id: WORKTREE_ONE,
          git_url: 'https://github.com/acme/kilo-mobile.git',
          git_branch: 'fix/%E8%AB%8B%E6%B1%82%E6%9B%B8',
          title: 'Stack base',
          associatedPr: { number: 42 },
        },
      ],
    };
    listQuery.mockResolvedValue(payload);

    const { renderer, queryClient, unmount } = await renderWithProviders(createElement(Probe));

    await waitFor(() => {
      const node = renderer.root.findAll(item => Object.is(item.type, 'StackedWorkspaceProbe'))[0];
      return node?.props.isLoading === false;
    });

    const node = renderer.root.findAll(item => Object.is(item.type, 'StackedWorkspaceProbe'))[0];
    expect(node?.props.candidates).toEqual([
      {
        worktreeId: WORKTREE_ONE,
        repository: 'acme/kilo-mobile',
        branch: 'fix/請求書',
        title: 'Stack base',
        prNumber: 42,
      },
    ]);

    const entries = queryClient.getQueryCache().getAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.queryKey[0]).toEqual(['cliSessionsV2', 'list']);
    expect(entries[0]?.state.data).toBe(payload);

    unmount();
  });
});
