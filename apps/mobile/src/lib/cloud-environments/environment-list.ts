import { type Href } from 'expo-router';

import { encodeRouteSegment } from '@/lib/route-params';

import { type EnvironmentSummaryRow } from './environment-selection';

type RepositoryIdentity = Readonly<{ key: string; label: string }>;

type RepositoryGroup = Readonly<{
  key: string;
  label: string;
  environments: readonly EnvironmentSummaryRow[];
}>;

function cloneUrlPath(cloneUrl: string): string | null {
  const withoutSuffix = cloneUrl.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i.exec(withoutSuffix);
  if (scheme?.[1] !== undefined) {
    return scheme[1];
  }
  const scp = /^[^@\s]+@[^:\s]+:(.+)$/.exec(withoutSuffix);
  return scp?.[1] ?? null;
}

function gitlabProjectPath(repoFullName: string, cloneUrl: string | null | undefined): string {
  if (!cloneUrl) {
    return repoFullName;
  }
  const path = cloneUrlPath(cloneUrl);
  if (path === null) {
    return repoFullName;
  }
  const trimmed = path.replace(/^\/+/, '').replace(/\.git$/, '');
  if (trimmed === '') {
    return repoFullName;
  }
  const segments = trimmed.split('/');
  const projectPath = segments.slice(-repoFullName.split('/').length).join('/');
  return projectPath.toLocaleLowerCase() === repoFullName.toLocaleLowerCase()
    ? projectPath
    : repoFullName;
}

function repositoryIdentity(
  platform: 'github' | 'gitlab' | 'bitbucket',
  repoFullName: string,
  options: {
    gitlabCloneUrl?: string | null;
    bitbucketWorkspaceUuid?: string | null;
    bitbucketRepositoryUuid?: string | null;
  } = {}
): RepositoryIdentity {
  if (platform === 'github') {
    return { key: `github:${repoFullName.toLocaleLowerCase()}`, label: repoFullName };
  }
  if (platform === 'gitlab') {
    const projectPath = gitlabProjectPath(repoFullName, options.gitlabCloneUrl);
    return { key: `gitlab:${projectPath.toLocaleLowerCase()}`, label: projectPath };
  }
  const workspaceUuid = (options.bitbucketWorkspaceUuid ?? '').toLocaleLowerCase();
  const repositoryUuid = (options.bitbucketRepositoryUuid ?? '').toLocaleLowerCase();
  return {
    key: `bitbucket:${workspaceUuid}:${repositoryUuid}`,
    label: repoFullName,
  };
}

function repositoriesForEnvironment(environment: EnvironmentSummaryRow): RepositoryIdentity[] {
  if ('repositories' in environment) {
    return environment.repositories.map(entry =>
      repositoryIdentity(entry.platform, entry.repoFullName, {
        gitlabCloneUrl: entry.platform === 'gitlab' ? entry.gitlabCloneUrl : undefined,
        bitbucketWorkspaceUuid:
          entry.platform === 'bitbucket' ? entry.bitbucketWorkspaceUuid : undefined,
        bitbucketRepositoryUuid:
          entry.platform === 'bitbucket' ? entry.bitbucketRepositoryUuid : undefined,
      })
    );
  }
  return [
    repositoryIdentity(environment.platform, environment.repoFullName, {
      gitlabCloneUrl: environment.platform === 'gitlab' ? environment.gitlabCloneUrl : undefined,
      bitbucketWorkspaceUuid:
        environment.platform === 'bitbucket' ? environment.bitbucketWorkspaceUuid : undefined,
      bitbucketRepositoryUuid:
        environment.platform === 'bitbucket' ? environment.bitbucketRepositoryUuid : undefined,
    }),
  ];
}

/**
 * Groups environments by every repository they contain, so an environment that
 * spans several repositories appears under each one. Groups sort by their
 * displayed repository name, and each group keeps the list's environment order.
 */
export function groupEnvironmentsByRepository(
  environments: readonly EnvironmentSummaryRow[]
): readonly RepositoryGroup[] {
  const groups = new Map<string, { label: string; environments: EnvironmentSummaryRow[] }>();
  for (const environment of environments) {
    for (const repository of repositoriesForEnvironment(environment)) {
      const existing = groups.get(repository.key);
      if (existing === undefined) {
        groups.set(repository.key, { label: repository.label, environments: [environment] });
      } else if (!existing.environments.some(item => item.id === environment.id)) {
        existing.environments.push(environment);
      }
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => ({ key, label: group.label, environments: group.environments }))
    .sort(
      (left, right) =>
        left.label.toLocaleLowerCase().localeCompare(right.label.toLocaleLowerCase()) ||
        left.key.localeCompare(right.key)
    );
}

/** The native environments list route for the given organization scope. */
export function environmentsListHref(organizationId?: string): Href {
  const query = organizationId === undefined ? '' : `?org=${encodeURIComponent(organizationId)}`;
  return `/(app)/(tabs)/(3_profile)/environments${query}` as Href;
}

/**
 * The web Cloud Agent settings path that edits environments, for the given
 * organization scope. The caller prefixes the configured web origin.
 */
export function environmentSettingsPath(organizationId?: string): string {
  const organizationPrefix =
    organizationId === undefined ? '' : `/organizations/${encodeRouteSegment(organizationId)}`;
  return `${organizationPrefix}/cloud?settings=environments`;
}
