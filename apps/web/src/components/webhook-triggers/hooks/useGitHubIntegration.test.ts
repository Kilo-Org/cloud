import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlatformIntegrationSetupStatus } from '@/lib/integrations/platform-integration-setup-status';
import type { useGitHubIntegration as UseGitHubIntegration } from './useGitHubIntegration';

const useQuery = jest.fn();
const setupStatusQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['setup', input],
  input,
}));
const listGitHubRepositoriesQueryOptions = jest.fn(() => ({ queryKey: ['repos'] }));
const listOrgGitHubRepositoriesQueryOptions = jest.fn(() => ({ queryKey: ['org-repos'] }));

jest.mock('@tanstack/react-query', () => ({ useQuery: (...args: unknown[]) => useQuery(...args) }));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    platformIntegrations: {
      listSetupStatus: { queryOptions: setupStatusQueryOptions },
    },
    cloudAgentNext: {
      listGitHubRepositories: { queryOptions: listGitHubRepositoriesQueryOptions },
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: { queryOptions: listOrgGitHubRepositoriesQueryOptions },
      },
    },
  }),
}));

let useGitHubIntegration!: typeof UseGitHubIntegration;

beforeEach(async () => {
  ({ useGitHubIntegration } = await import('./useGitHubIntegration'));
});

afterEach(() => {
  useQuery.mockReset();
  setupStatusQueryOptions.mockClear();
  listGitHubRepositoriesQueryOptions.mockClear();
  listOrgGitHubRepositoriesQueryOptions.mockClear();
});

function renderHook(organizationId?: string) {
  let result: ReturnType<typeof UseGitHubIntegration> | undefined;
  function Harness() {
    result = useGitHubIntegration(organizationId);
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness));
  if (!result) throw new Error('hook did not render');
  return result;
}

function githubStatus(
  installed: boolean,
  errorMessage?: string,
  workflowAvailable?: boolean
): PlatformIntegrationSetupStatus {
  return {
    platform: 'github',
    installed,
    installation: null,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(workflowAvailable === undefined ? {} : { workflowAvailable }),
  };
}

describe('useGitHubIntegration', () => {
  it('queries listSetupStatus in personal context and never lists repositories', () => {
    useQuery.mockReturnValue({ isLoading: false, data: [githubStatus(true)] });

    const result = renderHook();

    expect(setupStatusQueryOptions).toHaveBeenCalledTimes(1);
    expect(setupStatusQueryOptions).toHaveBeenCalledWith(undefined);
    expect(listGitHubRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(listOrgGitHubRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(result).toEqual({
      isLoading: false,
      isIntegrationMissing: false,
      errorMessage: undefined,
    });
  });

  it('queries listSetupStatus in organization context and never lists repositories', () => {
    useQuery.mockReturnValue({ isLoading: false, data: [githubStatus(false)] });

    const organizationId = '00000000-0000-0000-0000-000000000000';
    const result = renderHook(organizationId);

    expect(setupStatusQueryOptions).toHaveBeenCalledWith({ organizationId });
    expect(listGitHubRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(listOrgGitHubRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(result).toEqual({
      isLoading: false,
      isIntegrationMissing: true,
      errorMessage: 'No GitHub integration found for this organization',
    });
  });

  it('forwards the setup status reason when a GitHub connection is unavailable', () => {
    useQuery.mockReturnValue({
      isLoading: false,
      data: [githubStatus(false, 'GitHub integration requires reauthorization')],
    });

    expect(renderHook().errorMessage).toBe('GitHub integration requires reauthorization');
  });

  it('treats an existing connection that cannot serve workflows as missing', () => {
    useQuery.mockReturnValue({
      isLoading: false,
      data: [githubStatus(true, 'GitHub integration requires reauthorization')],
    });

    expect(renderHook()).toEqual({
      isLoading: false,
      isIntegrationMissing: true,
      errorMessage: 'GitHub integration requires reauthorization',
    });
  });

  it('treats an explicit workflowAvailable false as missing even when installed without error', () => {
    useQuery.mockReturnValue({
      isLoading: false,
      data: [githubStatus(true, undefined, false)],
    });

    expect(renderHook()).toEqual({
      isLoading: false,
      isIntegrationMissing: true,
      errorMessage: 'No GitHub integration found for this user',
    });
  });

  it('treats an explicit workflowAvailable true as available regardless of installed or error', () => {
    useQuery.mockReturnValue({
      isLoading: false,
      data: [githubStatus(false, 'GitHub integration requires reauthorization', true)],
    });

    expect(renderHook()).toEqual({
      isLoading: false,
      isIntegrationMissing: false,
      errorMessage: undefined,
    });
  });

  it('reports the context-specific missing message when GitHub has no setup status', () => {
    useQuery.mockReturnValue({
      isLoading: false,
      data: [{ platform: 'slack', installed: true, installation: null }],
    });
    expect(renderHook().errorMessage).toBe('No GitHub integration found for this user');

    const organizationId = '00000000-0000-0000-0000-000000000000';
    expect(renderHook(organizationId).errorMessage).toBe(
      'No GitHub integration found for this organization'
    );
  });

  it('is not missing while loading or when the query has no data', () => {
    useQuery.mockReturnValue({ isLoading: true, data: undefined });
    expect(renderHook()).toEqual({
      isLoading: true,
      isIntegrationMissing: false,
      errorMessage: undefined,
    });

    useQuery.mockReturnValue({ isLoading: false, data: undefined });
    expect(renderHook()).toEqual({
      isLoading: false,
      isIntegrationMissing: false,
      errorMessage: undefined,
    });
  });

  it('is missing when GitHub is absent or inactive and not missing when installed', () => {
    useQuery.mockReturnValue({
      isLoading: false,
      data: [{ platform: 'slack', installed: true, installation: null }],
    });
    expect(renderHook()).toEqual({
      isLoading: false,
      isIntegrationMissing: true,
      errorMessage: 'No GitHub integration found for this user',
    });

    useQuery.mockReturnValue({ isLoading: false, data: [githubStatus(false)] });
    expect(renderHook().isIntegrationMissing).toBe(true);

    useQuery.mockReturnValue({ isLoading: false, data: [githubStatus(true)] });
    expect(renderHook().isIntegrationMissing).toBe(false);
  });
});
