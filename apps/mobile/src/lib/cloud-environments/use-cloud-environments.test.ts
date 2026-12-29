import { describe, expect, it, vi } from 'vitest';

import { environmentsListHref } from './environment-routes';
import {
  type CloudEnvironmentSummaryRow,
  environmentRepositoryLabel,
  useCloudEnvironments,
} from './use-cloud-environments';

const queryOptions = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());

vi.mock('@tanstack/react-query', () => ({ useQuery: query }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudEnvironments: {
      listAll: { queryOptions },
    },
  }),
}));

const base = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 0,
  configurationRevision: 1,
  sandboxAllocation: null,
} as const;

function v1Environment(id: string, repoFullName: string): CloudEnvironmentSummaryRow {
  return {
    ...base,
    id,
    name: `Environment ${id}`,
    platform: 'github',
    repoFullName,
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  };
}

function v2Environment(id: string, repoFullNames: readonly string[]): CloudEnvironmentSummaryRow {
  return {
    ...base,
    id,
    name: `Environment ${id}`,
    repositories: repoFullNames.map(repoFullName => ({
      platform: 'github' as const,
      repoFullName,
    })),
  };
}

describe('environmentRepositoryLabel', () => {
  it('names the single repository of a v1 environment', () => {
    expect(environmentRepositoryLabel(v1Environment('env-1', 'acme/widgets'))).toBe('acme/widgets');
  });

  it('joins every repository of a v2 environment', () => {
    expect(environmentRepositoryLabel(v2Environment('env-2', ['acme/api', 'acme/shared']))).toBe(
      'acme/api, acme/shared'
    );
  });
});

describe('environmentsListHref', () => {
  it('opens the personal list without an org query and scopes an organization', () => {
    expect(environmentsListHref()).toBe('/(app)/(tabs)/(3_profile)/environments');
    expect(environmentsListHref(null)).toBe('/(app)/(tabs)/(3_profile)/environments');
    expect(environmentsListHref('org-1')).toBe('/(app)/(tabs)/(3_profile)/environments?org=org-1');
  });
});

describe('useCloudEnvironments', () => {
  it('reads listAll for the personal scope with the resolved enabled flag', () => {
    query.mockReturnValue('result');
    queryOptions.mockReturnValue('options');

    expect(useCloudEnvironments(undefined, true)).toBe('result');
    expect(queryOptions).toHaveBeenLastCalledWith({}, { enabled: true });
    expect(query).toHaveBeenLastCalledWith('options');
  });

  it('forwards an organization scope and the disabled gate until membership resolves', () => {
    queryOptions.mockReturnValue('options');

    useCloudEnvironments('org-1', false);
    expect(queryOptions).toHaveBeenLastCalledWith({ organizationId: 'org-1' }, { enabled: false });
  });
});
