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
let mockProfileResult: QueryResult;
let mockProfileIds: string[] = [];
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
  useProfile: (profileId: string) => {
    mockProfileIds.push(profileId);
    return mockProfileResult;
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
} {
  mockRepoBindingsOptions = undefined;
  mockProfileIds = [];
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

beforeEach(() => {
  mockProfilesResult = { data: [], isPending: false, isError: false, refetch: mockRefetch };
  mockCombinedResult = {
    data: { allProfiles: [profileSummary], effectiveDefaultId: 'profile-default' },
    isPending: false,
    isError: false,
    refetch: mockRefetch,
  };
  mockProfileResult = {
    data: { id: 'profile-bound' },
    isPending: false,
    isError: false,
    refetch: mockRefetch,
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
