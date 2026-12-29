import { describe, expect, it } from 'vitest';

import {
  environmentSettingsPath,
  environmentsListHref,
  groupEnvironmentsByRepository,
} from './environment-list';
import { type EnvironmentSummaryRow } from './environment-selection';

const base = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 0,
  configurationRevision: 1,
  sandboxAllocation: null,
};

const environments: readonly EnvironmentSummaryRow[] = [
  {
    ...base,
    id: '00000000-0000-4000-8000-000000000001',
    name: 'GitHub workspace',
    platform: 'github',
    repoFullName: 'Acme/Web',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    ...base,
    id: '00000000-0000-4000-8000-000000000002',
    name: 'GitLab workspace',
    platform: 'gitlab',
    repoFullName: 'acme/api',
    gitlabCloneUrl: 'https://gitlab.example.com/group/acme/api.git',
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    ...base,
    id: '00000000-0000-4000-8000-000000000003',
    name: 'Bitbucket workspace',
    platform: 'bitbucket',
    repoFullName: 'acme/release',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: 'WORKSPACE-UUID',
    bitbucketRepositoryUuid: 'REPOSITORY-UUID',
  },
  {
    ...base,
    id: '00000000-0000-4000-8000-000000000004',
    name: 'Shared workspace',
    repositories: [
      {
        platform: 'github',
        repoFullName: 'acme/web',
      },
      {
        platform: 'github',
        repoFullName: 'acme/docs',
      },
    ],
  },
];

describe('groupEnvironmentsByRepository', () => {
  it('groups GitHub, GitLab and Bitbucket repositories by their identity', () => {
    const groups = groupEnvironmentsByRepository(environments);

    expect(groups.map(group => group.label)).toEqual([
      'acme/api',
      'acme/docs',
      'acme/release',
      'Acme/Web',
    ]);
    expect(groups.find(group => group.label === 'acme/api')?.environments.map(e => e.name)).toEqual(
      ['GitLab workspace']
    );
    expect(
      groups.find(group => group.label === 'acme/release')?.environments.map(e => e.name)
    ).toEqual(['Bitbucket workspace']);
    expect(groups.find(group => group.label === 'Acme/Web')?.environments.map(e => e.name)).toEqual(
      ['GitHub workspace', 'Shared workspace']
    );
    expect(
      groups.find(group => group.label === 'acme/docs')?.environments.map(e => e.name)
    ).toEqual(['Shared workspace']);
  });

  it('keeps repository identities case-insensitive', () => {
    const githubEnvironment = environments[0];
    if (!githubEnvironment) {
      throw new Error('missing GitHub environment');
    }
    const groups = groupEnvironmentsByRepository([
      githubEnvironment,
      {
        ...base,
        id: '00000000-0000-4000-8000-000000000005',
        name: 'Lowercase duplicate',
        platform: 'github',
        repoFullName: 'acme/web',
        gitlabCloneUrl: null,
        bitbucketWorkspaceUuid: null,
        bitbucketRepositoryUuid: null,
      },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.environments.map(e => e.name)).toEqual([
      'GitHub workspace',
      'Lowercase duplicate',
    ]);
  });
});

describe('environment routes', () => {
  it('builds the native list href for personal and organization scopes', () => {
    expect(environmentsListHref()).toBe('/(app)/(tabs)/(3_profile)/environments');
    expect(environmentsListHref('org-1')).toBe('/(app)/(tabs)/(3_profile)/environments?org=org-1');
  });

  it('builds the web settings path for personal and organization scopes', () => {
    expect(environmentSettingsPath()).toBe('/cloud?settings=environments');
    expect(environmentSettingsPath('org-1')).toBe(
      '/organizations/org-1/cloud?settings=environments'
    );
  });
});
