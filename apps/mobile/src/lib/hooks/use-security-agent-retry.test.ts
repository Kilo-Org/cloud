import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { type PausedReadsRetry } from '@/lib/query/retry-paused-read';
import { useRetrySecurityAgentSettings } from './use-security-agent-retry';

const trpc = vi.hoisted(() => ({
  securityAgent: {
    getPermissionStatus: { queryKey: () => ['securityAgent', 'getPermissionStatus'] },
    getConfig: { queryKey: () => ['securityAgent', 'getConfig'] },
    getRepositoryCount: { queryKey: () => ['securityAgent', 'getRepositoryCount'] },
    getRepositories: {
      queryKey: (input: { includeDependabotAlerts: boolean }) => [
        'securityAgent',
        'getRepositories',
        input,
      ],
    },
  },
  organizations: {
    list: { queryKey: () => ['organizations', 'list'] },
    securityAgent: {
      getPermissionStatus: {
        queryKey: (input: { organizationId: string }) => [
          'organizations',
          'securityAgent',
          'getPermissionStatus',
          input,
        ],
      },
      getConfig: {
        queryKey: (input: { organizationId: string }) => [
          'organizations',
          'securityAgent',
          'getConfig',
          input,
        ],
      },
      getRepositoryCount: {
        queryKey: (input: { organizationId: string }) => [
          'organizations',
          'securityAgent',
          'getRepositoryCount',
          input,
        ],
      },
      getRepositories: {
        queryKey: (input: { organizationId: string; includeDependabotAlerts: boolean }) => [
          'organizations',
          'securityAgent',
          'getRepositories',
          input,
        ],
      },
    },
  },
}));

vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpc }));

const PERSONAL_BASE_KEYS = [
  ['securityAgent', 'getPermissionStatus'],
  ['securityAgent', 'getConfig'],
] as const;

const ORG_BASE_KEYS = [
  ['organizations', 'securityAgent', 'getPermissionStatus', { organizationId: 'org-1' }],
  ['organizations', 'securityAgent', 'getConfig', { organizationId: 'org-1' }],
] as const;

type ScopeOptions = { repositories?: 'list' | 'count' | false };

function mount(queryClient: QueryClient, scope = 'personal', options?: ScopeOptions) {
  const observed: PausedReadsRetry[] = [];
  function Probe() {
    observed.push(useRetrySecurityAgentSettings(scope, options));
    return null;
  }
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
    );
  });
  const latest = observed.at(-1);
  if (!latest) {
    throw new Error('the hook did not render');
  }
  return {
    observed,
    retry: latest.retry,
    clearLastAttemptFailed: latest.clearLastAttemptFailed,
    unmount: () => {
      act(() => {
        ref.current?.unmount();
      });
    },
  };
}

function seedQueries(queryClient: QueryClient, keys: readonly (readonly unknown[])[]) {
  for (const key of keys) {
    queryClient.setQueryData(key, {});
  }
}

describe('useRetrySecurityAgentSettings', () => {
  it('admits only one attempt for overlapping same-tick retry calls', async () => {
    const queryClient = new QueryClient();
    const keys = [
      ...PERSONAL_BASE_KEYS,
      ['securityAgent', 'getRepositories', { includeDependabotAlerts: false }],
    ] as const;
    seedQueries(queryClient, keys);
    const cancelSpy = vi.spyOn(queryClient, 'cancelQueries').mockResolvedValue(undefined);
    const querySpy = vi.spyOn(queryClient, 'query').mockResolvedValue({});
    const hook = mount(queryClient);

    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = hook.retry();
      second = hook.retry();
    });
    await act(async () => {
      await Promise.all([first, second]);
    });

    expect(cancelSpy).toHaveBeenCalledTimes(keys.length);
    expect(querySpy).toHaveBeenCalledTimes(keys.length);
    expect(hook.observed.at(-1)?.isRetrying).toBe(false);
    hook.unmount();
  });

  it('tracks a partial-batch rejection and clears it on request', async () => {
    const queryClient = new QueryClient();
    seedQueries(queryClient, PERSONAL_BASE_KEYS);
    vi.spyOn(queryClient, 'cancelQueries').mockResolvedValue(undefined);
    vi.spyOn(queryClient, 'query').mockImplementation(options =>
      options.queryKey[1] === 'getConfig'
        ? Promise.reject(new Error('still offline'))
        : Promise.resolve({})
    );
    const hook = mount(queryClient);

    await act(async () => {
      await hook.retry();
    });
    expect(hook.observed.at(-1)?.lastAttemptFailed).toBe(true);
    expect(hook.observed.at(-1)?.isRetrying).toBe(false);

    act(() => {
      hook.clearLastAttemptFailed();
    });
    expect(hook.observed.at(-1)?.lastAttemptFailed).toBe(false);
    hook.unmount();
  });

  const cases: {
    scope: string;
    options?: ScopeOptions;
    expected: readonly (readonly unknown[])[];
  }[] = [
    {
      scope: 'personal',
      options: undefined,
      expected: [
        ...PERSONAL_BASE_KEYS,
        ['securityAgent', 'getRepositories', { includeDependabotAlerts: false }],
      ],
    },
    {
      scope: 'personal',
      options: { repositories: 'count' },
      expected: [...PERSONAL_BASE_KEYS, ['securityAgent', 'getRepositoryCount']],
    },
    {
      scope: 'personal',
      options: { repositories: false },
      expected: [...PERSONAL_BASE_KEYS],
    },
    {
      scope: 'org-1',
      options: undefined,
      expected: [
        ...ORG_BASE_KEYS,
        [
          'organizations',
          'securityAgent',
          'getRepositories',
          { organizationId: 'org-1', includeDependabotAlerts: false },
        ],
        ['organizations', 'list'],
      ],
    },
    {
      scope: 'org-1',
      options: { repositories: 'count' },
      expected: [
        ...ORG_BASE_KEYS,
        ['organizations', 'securityAgent', 'getRepositoryCount', { organizationId: 'org-1' }],
        ['organizations', 'list'],
      ],
    },
    {
      scope: 'org-1',
      options: { repositories: false },
      expected: [...ORG_BASE_KEYS, ['organizations', 'list']],
    },
  ];
  it.each(cases)(
    'retries the canonical keys for $scope with $options',
    async ({ scope, options, expected }) => {
      const queryClient = new QueryClient();
      seedQueries(queryClient, expected);
      const cancelSpy = vi.spyOn(queryClient, 'cancelQueries').mockResolvedValue(undefined);
      vi.spyOn(queryClient, 'query').mockResolvedValue({});
      const hook = mount(queryClient, scope, options);

      await act(async () => {
        await hook.retry();
      });

      expect(cancelSpy.mock.calls.map(call => call[0]?.queryKey)).toEqual(expected);
      hook.unmount();
    }
  );
});
