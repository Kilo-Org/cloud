import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useSecurityAgentCapability,
  useSecurityAgentRepositories,
  useSecurityAgentRepositoryCount,
  useSecurityAnalysisCapacity,
} from './use-security-agent';
import { SECURITY_ANALYSIS_CAPACITY_POLL_MS } from '@/lib/security-analysis-capacity';

// use-security-agent.ts re-exports the mutation hooks from
// use-security-agent-mutations.ts; stub that module so loading this file in
// node does not pull in the mutation graph (expo-router, outbox, etc.).
vi.mock('@/lib/hooks/use-security-agent-mutations', () => ({
  useSaveSecurityAgentConfig: () => ({}),
  useSetSecurityAgentEnabled: () => ({}),
  useTrackSecurityAgentInteraction: () => ({}),
  useTriggerSecuritySync: () => ({}),
}));

type OrgListEntry = { organizationId: string; role: string };

/** The capacity counters the analysis-capacity hook reads. */
type CapacityCounts = {
  runningCount?: number;
  concurrencyLimit?: number;
  canStartAnalysis?: boolean;
};

const queryState = vi.hoisted(() => ({
  data: undefined as OrgListEntry[] | CapacityCounts | undefined,
  isLoading: false,
  isError: false,
  isFetching: false,
  isPending: false,
  fetchStatus: 'idle' as 'idle' | 'fetching' | 'paused',
  error: undefined as unknown,
  dataUpdatedAt: 0,
  errorUpdatedAt: 0,
  refetch: vi.fn(),
  options: [] as Record<string, unknown>[],
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    queryState.options.push(options);
    return options.procedure ? options : queryState;
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryOptions: () => ({}) },
      securityAgent: {
        listFindings: { queryOptions: () => ({ queryName: 'listFindings' }) },
        getAnalysisCapacity: {
          queryOptions: () => ({ queryName: 'orgAnalysisCapacity' }),
        },
        getRepositories: {
          queryOptions: (input: { organizationId: string; includeDependabotAlerts?: boolean }) => ({
            procedure: 'orgRepositories',
            input,
          }),
        },
        getRepositoryCount: {
          queryOptions: (input: { organizationId: string }) => ({ procedure: 'orgCount', input }),
        },
      },
    },
    securityAgent: {
      listFindings: { queryOptions: () => ({ queryName: 'listFindings' }) },
      getAnalysisCapacity: {
        queryOptions: () => ({ queryName: 'personalAnalysisCapacity' }),
      },
      getRepositories: {
        queryOptions: (input: { includeDependabotAlerts?: boolean }) => ({
          procedure: 'personalRepositories',
          input,
        }),
      },
      getRepositoryCount: { queryOptions: () => ({ procedure: 'personalCount' }) },
    },
  }),
}));

// The role read observes `organizations.list` through the hook that owns that
// entry's options, and that hook reads the auth token. Only the token matters
// here, so the auth module stays out of this node project.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));

function capabilityFor(scope: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- the mocked hooks have no React state; this mirrors use-code-reviewer.test.ts
  return useSecurityAgentCapability(scope);
}

beforeEach(() => {
  queryState.data = undefined;
  queryState.isLoading = false;
  queryState.isError = false;
  queryState.isFetching = false;
  queryState.isPending = false;
  queryState.fetchStatus = 'idle';
  queryState.error = undefined;
  queryState.dataUpdatedAt = 0;
  queryState.errorUpdatedAt = 0;
  queryState.refetch.mockReset();
  queryState.options.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useSecurityAgentRepositories', () => {
  it('skips Dependabot availability probes in personal and organization scopes', () => {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- mocked hooks have no React state
    const personalResult = useSecurityAgentRepositories('personal');
    expect(queryState.options).toEqual([
      {
        procedure: 'personalRepositories',
        input: { includeDependabotAlerts: false },
        enabled: true,
      },
      {
        procedure: 'orgRepositories',
        input: { organizationId: 'personal', includeDependabotAlerts: false },
        enabled: false,
      },
    ]);
    expect(personalResult).toEqual(queryState.options[0]);

    queryState.options.length = 0;
    const organizationId = '00000000-0000-4000-8000-000000000001';
    // eslint-disable-next-line react-hooks/rules-of-hooks -- mocked hooks have no React state
    const orgResult = useSecurityAgentRepositories(organizationId);
    expect(queryState.options).toEqual([
      {
        procedure: 'personalRepositories',
        input: { includeDependabotAlerts: false },
        enabled: false,
      },
      {
        procedure: 'orgRepositories',
        input: { organizationId, includeDependabotAlerts: false },
        enabled: true,
      },
    ]);
    expect(orgResult).toEqual(queryState.options[1]);
  });
});

describe('useSecurityAgentRepositoryCount', () => {
  it('enables and returns only the personal count query in personal scope', () => {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- mocked hooks have no React state
    const result = useSecurityAgentRepositoryCount('personal');
    const personal = { procedure: 'personalCount', enabled: true };
    const org = { procedure: 'orgCount', enabled: false, input: { organizationId: 'personal' } };
    expect(queryState.options).toEqual([personal, org]);
    expect(result).toEqual(personal);
  });

  it.each(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'])(
    'enables and returns the organization count query for %s',
    organizationId => {
      // eslint-disable-next-line react-hooks/rules-of-hooks -- mocked hooks have no React state
      const result = useSecurityAgentRepositoryCount(organizationId);
      const personal = { procedure: 'personalCount', enabled: false };
      const org = { procedure: 'orgCount', enabled: true, input: { organizationId } };
      expect(queryState.options).toEqual([personal, org]);
      expect(result).toEqual(org);
    }
  );

  it('disables the personal count query when enabled is false', () => {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- mocked hooks have no React state
    const result = useSecurityAgentRepositoryCount('personal', { enabled: false });
    const personal = { procedure: 'personalCount', enabled: false };
    const org = { procedure: 'orgCount', enabled: false, input: { organizationId: 'personal' } };
    expect(queryState.options).toEqual([personal, org]);
    expect(result).toEqual(personal);
  });

  it('disables both organization count queries when enabled is false', () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    // eslint-disable-next-line react-hooks/rules-of-hooks -- mocked hooks have no React state
    const result = useSecurityAgentRepositoryCount(organizationId, { enabled: false });
    const personal = { procedure: 'personalCount', enabled: false };
    const org = { procedure: 'orgCount', enabled: false, input: { organizationId } };
    expect(queryState.options).toEqual([personal, org]);
    expect(result).toEqual(org);
  });
});

describe('useSecurityAgentCapability status derivation', () => {
  it('returns allowed for the personal scope', () => {
    const capability = capabilityFor('personal');

    expect(capability.status).toBe('allowed');
    expect(capability.canManage).toBe(true);
  });

  it.each(['owner', 'admin', 'billing_manager'])(
    'returns allowed for an org with a settled %s role',
    role => {
      queryState.data = [{ organizationId: 'org_123', role }];
      const capability = capabilityFor('org_123');

      expect(capability.status).toBe('allowed');
      expect(capability.canManage).toBe(true);
    }
  );

  it('returns denied for an org with a settled member role', () => {
    queryState.data = [{ organizationId: 'org_123', role: 'member' }];
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('denied');
    expect(capability.canManage).toBe(false);
  });

  it('returns error when the org role query fails with no data', () => {
    queryState.data = undefined;
    queryState.isError = true;
    queryState.isPending = false;
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('error');
  });

  it('settles an offline uncached org role read into the error state', () => {
    // The read comes through the hook that owns the shared options, which ask
    // for `networkMode: 'always'`: an offline read fails once its request
    // deadline lands instead of pausing with no data, so the surface gets a
    // settled failure with a cause to name.
    const failure = new Error('Network request failed');
    queryState.data = undefined;
    queryState.isError = true;
    queryState.isPending = false;
    queryState.fetchStatus = 'idle';
    queryState.error = failure;
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('error');
    expect(capability.isError).toBe(true);
    expect(capability.error).toBe(failure);
    expect(capability.isPending).toBe(false);
    expect(capability.fetchStatus).toBe('idle');
    expect(capability.canManage).toBe(false);
  });

  it('observes the org role through the options that own the shared entry', () => {
    capabilityFor('org_123');

    // One cache entry serves every consumer, and React Query keeps the last
    // observer's options for all of them. An observer with defaulted options
    // would strip the offline settle for every other consumer, so this read
    // must pass the owning options.
    const sharedOptions = queryState.options.filter(options => 'networkMode' in options);
    expect(sharedOptions).not.toHaveLength(0);
    for (const options of sharedOptions) {
      expect(options.networkMode).toBe('always');
      expect(options.enabled).toBe(true);
    }
  });

  it('keeps the personal scope off the shared entry while still reading its options', () => {
    queryState.data = undefined;
    queryState.isError = false;
    queryState.isPending = true;
    queryState.fetchStatus = 'fetching';
    const capability = capabilityFor('personal');

    expect(capability.status).toBe('allowed');
    expect(capability.fetchStatus).toBe('idle');
    expect(capability.error).toBeUndefined();
    const sharedOptions = queryState.options.filter(options => 'networkMode' in options);
    expect(sharedOptions.at(-1)).toMatchObject({ networkMode: 'always', enabled: false });
  });

  it.each([
    { fetchStatus: 'fetching', isPending: true, isError: false },
    { fetchStatus: 'idle', isPending: false, isError: true },
  ] as const)('ignores an unavailable shared org query in personal scope: %j', state => {
    Object.assign(queryState, state);
    const capability = capabilityFor('personal');

    expect(capability.status).toBe('allowed');
    expect(capability.canManage).toBe(true);
    expect(capability.fetchStatus).toBe('idle');
  });

  it('falls back to loading for any other unresolved combination', () => {
    queryState.data = undefined;
    queryState.isError = false;
    queryState.isPending = false;
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('loading');
  });

  it('keeps a settled owner role authoritative when a background refetch fails', () => {
    queryState.data = [{ organizationId: 'org_123', role: 'owner' }];
    queryState.isError = true;
    queryState.isPending = false;
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('allowed');
    expect(capability.canManage).toBe(true);
  });

  it('keeps a settled member role denied when a background refetch fails', () => {
    queryState.data = [{ organizationId: 'org_123', role: 'member' }];
    queryState.isError = true;
    queryState.isPending = false;
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('denied');
    expect(capability.canManage).toBe(false);
  });

  it('reports a failed refetch whose cache has no role for this scope as an error, not a denial', () => {
    // A cached list that cannot answer for this scope is not a role: reading it
    // as "member" would disable every control with no way to retry.
    queryState.data = [{ organizationId: 'org_UNRELATED', role: 'owner' }];
    queryState.isError = true;
    queryState.isPending = false;
    const capability = capabilityFor('org_123');

    expect(capability.status).toBe('error');
    expect(capability.canManage).toBe(false);
    expect(capability.isError).toBe(true);
  });
});

describe('useSecurityAnalysisCapacity', () => {
  function capacityFor(scope: string, referenceUpdatedAt?: number) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- the mocked hooks have no React state; this mirrors capabilityFor above
    return useSecurityAnalysisCapacity(scope, true, referenceUpdatedAt);
  }

  function pollFor(runningCount: number, concurrencyLimit: number, failed = false) {
    return pollForData({ runningCount, concurrencyLimit }, failed);
  }

  function pollForData(data: CapacityCounts, failed = false) {
    const options = queryState.options.at(-1) as {
      refetchInterval: (query: { state: { data?: CapacityCounts; error?: unknown } }) => unknown;
    };
    return options.refetchInterval({
      state: { data, error: failed ? new Error('read') : null },
    });
  }

  it('queries the lightweight capacity procedure for personal and organization scopes', () => {
    capacityFor('personal');
    expect(queryState.options).toEqual([
      {
        queryName: 'personalAnalysisCapacity',
        enabled: true,
        refetchInterval: expect.any(Function),
      },
      {
        queryName: 'orgAnalysisCapacity',
        enabled: false,
        refetchInterval: expect.any(Function),
      },
    ]);

    queryState.options.length = 0;
    const organizationId = '00000000-0000-4000-8000-000000000001';
    capacityFor(organizationId);
    expect(queryState.options).toEqual([
      {
        queryName: 'personalAnalysisCapacity',
        enabled: false,
        refetchInterval: expect.any(Function),
      },
      {
        queryName: 'orgAnalysisCapacity',
        enabled: true,
        refetchInterval: expect.any(Function),
      },
    ]);
    expect(
      queryState.options.some(
        option => (option as { queryName?: string }).queryName === 'listFindings'
      )
    ).toBe(false);
  });

  it('exposes the derived state next to the raw counters', () => {
    queryState.data = { runningCount: 1, concurrencyLimit: 3 };
    expect(capacityFor('personal').state).toBe('available');

    queryState.data = { runningCount: 3, concurrencyLimit: 3 };
    expect(capacityFor('personal').state).toBe('full');

    queryState.data = undefined;
    queryState.isLoading = true;
    expect(capacityFor('personal').state).toBe('loading');

    queryState.isError = true;
    expect(capacityFor('personal').state).toBe('error');
  });

  it('re-reads the counters only while the owner is at the limit', () => {
    queryState.data = { runningCount: 3, concurrencyLimit: 3 };
    capacityFor('personal');
    // A blocked list has nothing that changes on its own when a running
    // analysis finishes, so the read repeats until a slot frees.
    expect(pollFor(3, 3)).toBe(SECURITY_ANALYSIS_CAPACITY_POLL_MS);
    expect(pollFor(2, 3)).toBe(false);
    // A failed read keeps the last counts; the notice's retry owns recovery, so
    // the silent poll must stop rather than re-read every few seconds.
    expect(pollFor(3, 3, true)).toBe(false);
  });

  it('uses the server canStartAnalysis decision without requiring both counters', () => {
    queryState.data = { canStartAnalysis: true };
    const available = capacityFor('personal');
    expect(available.state).toBe('available');
    expect(available.canStartAnalysis).toBe(true);
    expect(pollForData({ canStartAnalysis: true })).toBe(false);

    queryState.data = { canStartAnalysis: false };
    const full = capacityFor('personal');
    expect(full.state).toBe('full');
    expect(pollForData({ canStartAnalysis: false })).toBe(SECURITY_ANALYSIS_CAPACITY_POLL_MS);

    // Server decision wins over disagreeing counters.
    queryState.data = { canStartAnalysis: false, runningCount: 0, concurrencyLimit: 3 };
    expect(capacityFor('personal').state).toBe('full');
    expect(pollForData({ canStartAnalysis: false, runningCount: 0, concurrencyLimit: 3 })).toBe(
      SECURITY_ANALYSIS_CAPACITY_POLL_MS
    );
  });

  it('re-reads a cached probe answer superseded by a newer delivered page', () => {
    queryState.data = { runningCount: 1, concurrencyLimit: 3 };
    queryState.dataUpdatedAt = 10;
    const capacity = capacityFor('personal', 20);
    const options = queryState.options.at(-1) as {
      refetchInterval: (query: {
        state: {
          data?: { runningCount?: number; concurrencyLimit?: number };
          error?: unknown;
          dataUpdatedAt?: number;
          errorUpdatedAt?: number;
        };
      }) => unknown;
    };
    const freshProbe = { dataUpdatedAt: 30, errorUpdatedAt: 0, error: null };
    expect(
      options.refetchInterval({
        state: { ...freshProbe, data: { runningCount: 1, concurrencyLimit: 3 } },
      })
    ).toBe(false);
    expect(
      options.refetchInterval({
        state: {
          data: { runningCount: 1, concurrencyLimit: 3 },
          error: null,
          dataUpdatedAt: 10,
          errorUpdatedAt: 0,
        },
      })
    ).toBe(SECURITY_ANALYSIS_CAPACITY_POLL_MS);
    expect(capacity.dataUpdatedAt).toBe(10);
    expect(capacity.errorUpdatedAt).toBe(0);
  });

  it('exposes whether the probe timestamps are available', () => {
    queryState.dataUpdatedAt = 42;
    queryState.errorUpdatedAt = 7;
    const capacity = capacityFor('personal');
    expect(capacity.dataUpdatedAt).toBe(42);
    expect(capacity.errorUpdatedAt).toBe(7);
  });
});
