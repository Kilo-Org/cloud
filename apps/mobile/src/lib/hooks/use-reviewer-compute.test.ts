import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useReviewerComputeOptions } from './use-reviewer-compute';

const state = vi.hoisted(() => ({
  inputs: [] as unknown[],
  queryOptions: [] as { enabled?: boolean; queryKey?: unknown }[],
  sentinel: { data: undefined },
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { enabled?: boolean; queryKey?: unknown }) => {
    state.queryOptions.push(options);
    return state.sentinel;
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      cloudAgentNext: {
        getSandboxSelectionOptions: {
          queryOptions: (input: unknown) => {
            state.inputs.push(input);
            return { queryKey: ['sandboxSelectionOptions', input] };
          },
        },
      },
    },
  }),
}));

beforeEach(() => {
  state.inputs.length = 0;
  state.queryOptions.length = 0;
});

describe('useReviewerComputeOptions', () => {
  it('queries review capabilities for an organization platform', () => {
    const result = useReviewerComputeOptions('org_1', 'github');

    expect(result).toBe(state.sentinel);
    expect(state.inputs).toEqual([
      {
        organizationId: 'org_1',
        repositoryType: 'github',
        capability: 'review',
      },
    ]);
    expect(state.queryOptions[0]?.enabled).toBe(true);
  });

  it('keeps the query disabled for a personal scope', () => {
    const result = useReviewerComputeOptions('personal', 'github');

    expect(result).toBe(state.sentinel);
    expect(state.queryOptions[0]?.enabled).toBe(false);
  });

  it('uses the platform as repositoryType for organization Bitbucket', () => {
    useReviewerComputeOptions('org_1', 'bitbucket');

    expect(state.inputs[0]).toEqual({
      organizationId: 'org_1',
      repositoryType: 'bitbucket',
      capability: 'review',
    });
  });
});
