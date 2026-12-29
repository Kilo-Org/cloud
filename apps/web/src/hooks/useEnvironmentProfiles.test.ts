/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest mocks must be registered before loading the hook. */
import { jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as UseEnvironmentProfilesModule from './useEnvironmentProfiles';

type QueryResult = {
  data?: unknown;
  isPending: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
};

let mockRepoBindingsOptions: { organizationId?: string; enabled?: boolean } | undefined;
let mockRepoBindingsResult: QueryResult;
let mockProfilesResult: QueryResult;
let mockCombinedResult: QueryResult;
let mockVarsResults: Record<string, QueryResult>;
let mockProfileIds: string[] = [];
let mockVarsOptions: Array<{ organizationId?: string; enabled?: boolean }> = [];
let mockFullProfileCalls = 0;
let mockCapturedResult: ReturnType<
  typeof UseEnvironmentProfilesModule.useEnvironmentProfiles
> | null = null;

const mockRefetch = () => Promise.resolve();

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useRepoBindings: (options: { organizationId?: string; enabled?: boolean }) => {
    mockRepoBindingsOptions = options;
    return mockRepoBindingsResult;
  },
  useProfileMetadata: () => mockProfilesResult,
  useCombinedProfileMetadata: () => mockCombinedResult,
  useProfiles: () => mockProfilesResult,
  useCombinedProfiles: () => mockCombinedResult,
  useProfile: () => {
    mockFullProfileCalls += 1;
    return { data: undefined, isPending: false, isError: false, refetch: mockRefetch };
  },
  useProfileVars: (
    profileId: string,
    options: { organizationId?: string; enabled?: boolean } = {}
  ) => {
    mockProfileIds.push(profileId);
    mockVarsOptions.push(options);
    return (
      mockVarsResults[profileId] ?? {
        data: undefined,
        isPending: false,
        isError: false,
        refetch: mockRefetch,
      }
    );
  },
}));

const { useEnvironmentProfiles } =
  require('./useEnvironmentProfiles') as typeof UseEnvironmentProfilesModule;

Object.assign(globalThis, { React });

type HookProps = Parameters<typeof useEnvironmentProfiles>[0];

function renderHook(props: HookProps): {
  result: NonNullable<typeof mockCapturedResult>;
  repoBindingsOptions: { organizationId?: string; enabled?: boolean } | undefined;
  profileIds: string[];
  varsOptions: Array<{ organizationId?: string; enabled?: boolean }>;
} {
  mockRepoBindingsOptions = undefined;
  mockProfileIds = [];
  mockVarsOptions = [];
  mockCapturedResult = null;
  function Probe() {
    mockCapturedResult = useEnvironmentProfiles(props);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return {
    result: mockCapturedResult!,
    repoBindingsOptions: mockRepoBindingsOptions,
    profileIds: mockProfileIds,
    varsOptions: mockVarsOptions,
  };
}

const cachedBinding = {
  platform: 'github',
  repoFullName: 'Org/Repo',
  profileId: 'profile-bound',
};

const profileSummary = {
  id: 'profile-bound',
  name: 'Bound',
  isDefault: false,
  ownerType: 'organization',
};

const defaultSummary = {
  id: 'profile-default',
  name: 'Default',
  isDefault: true,
  ownerType: 'user',
};

beforeEach(() => {
  mockFullProfileCalls = 0;
  mockProfilesResult = {
    data: [defaultSummary],
    isPending: false,
    isError: false,
    refetch: mockRefetch,
  };
  mockCombinedResult = {
    data: { allProfiles: [profileSummary, defaultSummary], effectiveDefaultId: 'profile-default' },
    isPending: false,
    isError: false,
    refetch: mockRefetch,
  };
  mockVarsResults = {
    'profile-bound': {
      data: [{ key: 'BASE_KEY', value: 'private-base' }],
      isPending: false,
      isError: false,
      refetch: mockRefetch,
    },
    'profile-default': {
      data: [{ key: 'TOP_KEY', value: 'private-top' }],
      isPending: false,
      isError: false,
      refetch: mockRefetch,
    },
  };
  mockRepoBindingsResult = {
    data: [cachedBinding],
    isPending: true,
    isError: false,
    refetch: mockRefetch,
  };
});

describe('useEnvironmentProfiles repo bindings query', () => {
  it.each([
    {
      name: 'V2 multi-repository environment',
      props: {
        organizationId: 'org-1',
        repository: { platform: 'github', fullName: 'Org/Repo' },
        environment: { repositories: [{}] },
      },
    },
    {
      name: 'missing repository',
      props: { organizationId: 'org-1' },
    },
    {
      name: 'repository with empty fullName',
      props: {
        organizationId: 'org-1',
        repository: { platform: 'github', fullName: '' },
      },
    },
    {
      name: 'repository with whitespace fullName',
      props: {
        organizationId: 'org-1',
        repository: { platform: 'github', fullName: '   ' },
      },
    },
    {
      name: 'Bitbucket repository',
      props: {
        organizationId: 'org-1',
        repository: { platform: 'bitbucket', fullName: 'Org/Repo' },
      },
    },
    {
      name: 'disabled hook',
      props: {
        organizationId: 'org-1',
        repository: { platform: 'github', fullName: 'Org/Repo' },
        enabled: false,
      },
    },
  ])('disables the query and ignores cached bindings for $name', async ({ props }) => {
    const bindingsRefetch = jest.fn(mockRefetch);
    mockRepoBindingsResult = { ...mockRepoBindingsResult, refetch: bindingsRefetch };
    const { result, repoBindingsOptions, profileIds } = renderHook(props);

    expect(repoBindingsOptions?.enabled).toBe(false);
    // Cached binding data must not resolve a base layer when bindings cannot apply.
    expect(profileIds).not.toContain('profile-bound');
    // The disabled query is omitted from the loading/error/retry aggregation.
    expect(result.isLoading).toBe(false);
    expect(result.isError).toBe(false);
    await result.retry();
    expect(bindingsRefetch).not.toHaveBeenCalled();
  });

  it('enables the query and resolves bindings when they can apply', async () => {
    const bindingsRefetch = jest.fn(mockRefetch);
    mockRepoBindingsResult = {
      data: [cachedBinding],
      isPending: true,
      isError: false,
      refetch: bindingsRefetch,
    };

    const { result, repoBindingsOptions, profileIds } = renderHook({
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'org/repo' },
    });

    expect(repoBindingsOptions).toEqual({ organizationId: 'org-1', enabled: true });
    // The enabled bindings query participates in loading and retry.
    expect(result.isLoading).toBe(true);
    await result.retry();
    expect(bindingsRefetch).toHaveBeenCalledTimes(1);
    // The binding resolves the base layer profile.
    expect(profileIds).toContain('profile-bound');
  });

  it('preserves error reporting from an enabled bindings query', () => {
    mockRepoBindingsResult = {
      data: undefined,
      isPending: false,
      isError: true,
      refetch: mockRefetch,
    };

    const { result } = renderHook({
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'Org/Repo' },
    });

    expect(result.isError).toBe(true);
  });
});

describe('useEnvironmentProfiles layer vars queries', () => {
  it('loads only vars for each layer and composes names and keys in base-to-top order', () => {
    const { result, varsOptions, profileIds } = renderHook({
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'Org/Repo' },
    });

    expect(mockFullProfileCalls).toBe(0);
    expect(profileIds).toEqual(['profile-bound', 'profile-default']);
    expect(varsOptions).toEqual([
      { organizationId: 'org-1', enabled: true },
      { organizationId: undefined, enabled: true },
    ]);
    expect(result.profiles).toEqual([
      { id: 'profile-bound', name: 'Bound', vars: [{ key: 'BASE_KEY' }] },
      { id: 'profile-default', name: 'Default', vars: [{ key: 'TOP_KEY' }] },
    ]);
    expect(JSON.stringify(result.profiles)).not.toContain('private');
  });

  it('includes enabled layer vars queries in loading, error, and retry aggregation', async () => {
    const baseRefetch = jest.fn(mockRefetch);
    const topRefetch = jest.fn(mockRefetch);
    mockRepoBindingsResult = {
      data: [cachedBinding],
      isPending: false,
      isError: false,
      refetch: mockRefetch,
    };
    mockVarsResults['profile-bound'] = {
      data: undefined,
      isPending: true,
      isError: false,
      refetch: baseRefetch,
    };
    mockVarsResults['profile-default'] = {
      data: undefined,
      isPending: false,
      isError: false,
      refetch: topRefetch,
    };

    const { result } = renderHook({
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'Org/Repo' },
    });

    expect(result.profiles).toEqual([]);
    expect(result.isLoading).toBe(true);
    expect(result.isError).toBe(false);
    await result.retry();
    expect(baseRefetch).toHaveBeenCalledTimes(1);
    expect(topRefetch).toHaveBeenCalledTimes(1);

    mockVarsResults['profile-default'] = {
      data: undefined,
      isPending: false,
      isError: true,
      refetch: topRefetch,
    };
    const failed = renderHook({
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'Org/Repo' },
    });
    expect(failed.result.isError).toBe(true);
  });

  it('omits a layer until its metadata name and vars are both available', () => {
    mockVarsResults['profile-bound'] = {
      data: undefined,
      isPending: false,
      isError: false,
      refetch: mockRefetch,
    };
    const { result } = renderHook({
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'Org/Repo' },
    });

    expect(result.profiles).toEqual([
      { id: 'profile-default', name: 'Default', vars: [{ key: 'TOP_KEY' }] },
    ]);
  });
});
