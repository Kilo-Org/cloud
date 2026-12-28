import { describe, expect, it } from 'vitest';

import {
  type CloudEnvironmentSummary,
  environmentCountItems,
  environmentRepositorySummary,
  environmentsListHref,
} from './environment-routes';

const base = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  configurationRevision: 1,
  sandboxAllocation: null,
};

type EnvironmentRepository = Extract<
  CloudEnvironmentSummary,
  { repositories: unknown }
>['repositories'][number];

function v1Environment(): CloudEnvironmentSummary {
  return {
    ...base,
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Primary',
    plainVarCount: 2,
    secretCount: 1,
    commandCount: 1,
    platform: 'github',
    repoFullName: 'acme/widgets',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  };
}

function v2Environment(
  repositories: readonly { platform: 'github' | 'gitlab' | 'bitbucket'; repoFullName: string }[]
): CloudEnvironmentSummary {
  return {
    ...base,
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Multi',
    plainVarCount: 0,
    secretCount: 2,
    commandCount: 0,
    repositories: repositories.map((repository): EnvironmentRepository => {
      if (repository.platform === 'gitlab') {
        return {
          platform: 'gitlab',
          repoFullName: repository.repoFullName,
          gitlabCloneUrl: `https://gitlab.example.com/${repository.repoFullName}.git`,
        };
      }
      if (repository.platform === 'bitbucket') {
        return {
          platform: 'bitbucket',
          repoFullName: repository.repoFullName,
          bitbucketWorkspaceUuid: '00000000-0000-4000-8000-000000000003',
          bitbucketRepositoryUuid: '00000000-0000-4000-8000-000000000004',
        };
      }
      return { platform: 'github', repoFullName: repository.repoFullName };
    }),
  };
}

describe('environmentRepositorySummary', () => {
  it('formats a v1 environment repository', () => {
    expect(environmentRepositorySummary(v1Environment())).toBe('acme/widgets');
  });

  it('formats multi-repository and empty v2 environment shapes', () => {
    expect(
      environmentRepositorySummary(
        v2Environment([
          { platform: 'github', repoFullName: 'acme/api' },
          { platform: 'gitlab', repoFullName: 'acme/web' },
        ])
      )
    ).toBe('acme/api, acme/web');
    expect(environmentRepositorySummary(v2Environment([]))).toBe('');
  });
});

describe('environmentCountItems', () => {
  it('keeps only non-zero configuration counts in canonical order', () => {
    expect(environmentCountItems(v1Environment())).toEqual([
      { kind: 'plainVars', count: 2 },
      { kind: 'secrets', count: 1 },
      { kind: 'commands', count: 1 },
    ]);
    expect(environmentCountItems(v2Environment([]))).toEqual([{ kind: 'secrets', count: 2 }]);
  });
});

describe('environmentsListHref', () => {
  it('carries the organization scope only when one is selected', () => {
    expect(environmentsListHref()).toBe('/(app)/(tabs)/(3_profile)/environments');
    expect(environmentsListHref('org/one')).toBe(
      '/(app)/(tabs)/(3_profile)/environments?org=org%2Fone'
    );
  });
});
