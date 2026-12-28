/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest mocks must be registered before loading the hook. */
import { jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as UseSessionProfileLayersModule from './useSessionProfileLayers';

let mockRepoBindingsOptions: { organizationId?: string; enabled?: boolean } | undefined;
let mockRepoBindingsResult: { data?: unknown } = { data: [] };
let mockCapturedResult: ReturnType<
  typeof UseSessionProfileLayersModule.useSessionProfileLayers
> | null = null;

const profiles = [
  { id: 'profile-bound', name: 'Bound', isDefault: false, ownerType: 'organization' as const },
  { id: 'profile-default', name: 'Default', isDefault: true, ownerType: 'organization' as const },
];

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useRepoBindings: (options: { organizationId?: string; enabled?: boolean }) => {
    mockRepoBindingsOptions = options;
    return mockRepoBindingsResult;
  },
  useProfiles: () => ({ data: [], isLoading: false, error: null, refetch: jest.fn() }),
  useCombinedProfiles: () => ({
    data: { allProfiles: profiles, effectiveDefaultId: 'profile-default' },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
}));

const { useSessionProfileLayers } =
  require('./useSessionProfileLayers') as typeof UseSessionProfileLayersModule;

Object.assign(globalThis, { React });

type HookProps = Parameters<typeof useSessionProfileLayers>[0];

function renderHook(props: HookProps) {
  mockRepoBindingsOptions = undefined;
  mockCapturedResult = null;
  function Probe() {
    mockCapturedResult = useSessionProfileLayers(props);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return {
    result: mockCapturedResult!,
    repoBindingsOptions: mockRepoBindingsOptions,
  };
}

const cachedBinding = {
  platform: 'github',
  repoFullName: 'Org/Repo',
  profileId: 'profile-bound',
};

beforeEach(() => {
  mockRepoBindingsResult = { data: [cachedBinding] };
});

describe('useSessionProfileLayers repo bindings query', () => {
  it.each([
    {
      name: 'V2 multi-repository environment',
      props: {
        organizationId: 'org-1',
        selectedOverrideProfileId: null,
        repoFullName: 'Org/Repo',
        environment: { repositories: [{}] },
      },
    },
    {
      name: 'missing repoFullName',
      props: {
        organizationId: 'org-1',
        selectedOverrideProfileId: null,
      },
    },
    {
      name: 'empty repoFullName',
      props: {
        organizationId: 'org-1',
        selectedOverrideProfileId: null,
        repoFullName: '',
      },
    },
    {
      name: 'whitespace repoFullName',
      props: {
        organizationId: 'org-1',
        selectedOverrideProfileId: null,
        repoFullName: '   ',
        platform: 'github',
      },
    },
    {
      name: 'missing platform',
      props: {
        organizationId: 'org-1',
        selectedOverrideProfileId: null,
        repoFullName: 'Org/Repo',
      },
    },
    {
      name: 'Bitbucket platform',
      props: {
        organizationId: 'org-1',
        selectedOverrideProfileId: null,
        repoFullName: 'Org/Repo',
        platform: 'bitbucket',
      },
    },
  ])('disables the query and ignores cached bindings for $name', ({ props }) => {
    const { result, repoBindingsOptions } = renderHook(props);

    expect(repoBindingsOptions).toEqual({ organizationId: 'org-1', enabled: false });
    expect(result.layers.base).toBeNull();
    expect(result.layers.top).toEqual({ profileId: 'profile-default', source: 'default' });
  });

  it('enables the query and resolves the repo-bound layer when bindings can apply', () => {
    const { result, repoBindingsOptions } = renderHook({
      organizationId: 'org-1',
      selectedOverrideProfileId: null,
      repoFullName: 'org/repo',
      platform: 'github',
    });

    expect(repoBindingsOptions).toEqual({ organizationId: 'org-1', enabled: true });
    expect(result.layers.base).toEqual({ profileId: 'profile-bound', source: 'repo-binding' });
    expect(result.layers.top).toEqual({ profileId: 'profile-default', source: 'default' });
    expect(result.baseProfile?.id).toBe('profile-bound');
  });

  it('ignores a cached binding for a different platform', () => {
    const { result, repoBindingsOptions } = renderHook({
      organizationId: 'org-1',
      selectedOverrideProfileId: null,
      repoFullName: 'org/repo',
      platform: 'gitlab',
    });

    expect(repoBindingsOptions).toEqual({ organizationId: 'org-1', enabled: true });
    expect(result.layers.base).toBeNull();
    expect(result.layers.top).toEqual({ profileId: 'profile-default', source: 'default' });
  });
});
