import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environments,
  type CloudAgentEnvironment,
} from '@kilocode/db/schema';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  normalizeBitbucketUuid,
  normalizeGitlabCloneUrlIdentity,
  normalizeRepoFullName,
  type EnvironmentOwner,
  type EnvironmentPlatform,
  type EnvironmentRepositoryIdentity,
} from './environment-contracts';
import { OPEN_SETUP_RUN_STATUSES } from './environment-setup-contracts';

/**
 * Finding environments. A V1 environment holds one repository in its identity
 * columns and a V2 environment holds several in `repositories`. One repository
 * selection matches both through the same normalized values, so a V1 row and a V2
 * row that contain the same repository are both found.
 */

export function buildEnvironmentOwnershipCondition(owner: EnvironmentOwner) {
  return owner.type === 'user'
    ? eq(cloud_agent_environments.owned_by_user_id, owner.id)
    : eq(cloud_agent_environments.owned_by_organization_id, owner.id);
}

/** The same ownership alternative applied to setup runs. */
export function setupRunOwnershipCondition(owner: EnvironmentOwner) {
  return owner.type === 'user'
    ? eq(cloud_agent_environment_setup_runs.owned_by_user_id, owner.id)
    : eq(cloud_agent_environment_setup_runs.owned_by_organization_id, owner.id);
}

/**
 * Whether a draft environment is visible to a session because a setup run
 * owned by the same owner, still open and not failed, names it as its draft.
 */
export function allowedDraftRunCondition(input: {
  owner: EnvironmentOwner;
  environmentId: string;
  setupRunId: string;
}): SQL {
  const visibleStatuses = OPEN_SETUP_RUN_STATUSES.filter(status => status !== 'failed');
  return sql`exists (
    select 1
    from ${cloud_agent_environment_setup_runs}
    where ${cloud_agent_environment_setup_runs.id} = ${input.setupRunId}
      and ${setupRunOwnershipCondition(input.owner)}
      and ${cloud_agent_environment_setup_runs.draft_environment_id} = ${input.environmentId}
      and ${inArray(cloud_agent_environment_setup_runs.status, visibleStatuses)}
  )`;
}

type IdentityColumn =
  | 'repo_full_name'
  | 'gitlab_clone_url'
  | 'bitbucket_workspace_uuid'
  | 'bitbucket_repository_uuid';

/** The name of each identity column inside a V2 repository entry. */
const ENTRY_KEY_OF_COLUMN = {
  repo_full_name: 'repoFullName',
  gitlab_clone_url: 'gitlabCloneUrl',
  bitbucket_workspace_uuid: 'bitbucketWorkspaceUuid',
  bitbucket_repository_uuid: 'bitbucketRepositoryUuid',
} as const satisfies Record<IdentityColumn, string>;

/**
 * The normalized identity a repository selection is matched against: the
 * platform and the stored columns every comparison must agree on. Both match
 * forms below are built from it, so the normalization lives in exactly one place.
 */
type RepositoryMatch = {
  platform: EnvironmentPlatform;
  columns: ReadonlyArray<{ column: IdentityColumn; value: string }>;
};

function repositoryMatch(repository: EnvironmentRepositoryIdentity): RepositoryMatch {
  switch (repository.platform) {
    case 'github':
      return {
        platform: 'github',
        columns: [
          { column: 'repo_full_name', value: normalizeRepoFullName(repository.repoFullName) },
        ],
      };
    case 'gitlab':
      return {
        platform: 'gitlab',
        columns: [
          {
            column: 'gitlab_clone_url',
            value: normalizeGitlabCloneUrlIdentity(repository.cloneUrl),
          },
        ],
      };
    case 'bitbucket':
      return {
        platform: 'bitbucket',
        columns: [
          {
            column: 'bitbucket_workspace_uuid',
            value: normalizeBitbucketUuid(repository.workspaceUuid),
          },
          {
            column: 'bitbucket_repository_uuid',
            value: normalizeBitbucketUuid(repository.repositoryUuid),
          },
        ],
      };
  }
}

function gitlabCloneUrlIdentitySql(url: SQL): SQL {
  const withoutQuery = sql`regexp_replace(trim(${url}), '[?#].*$', '')`;
  const withoutScheme = sql`regexp_replace(${withoutQuery}, '^[A-Za-z][A-Za-z0-9+.-]*://([^/@]+@)?', '')`;
  const withoutScpUser = sql`regexp_replace(${withoutScheme}, '^[^@/\\s]+@([^:/\\s]+):', '\\1/')`;
  return sql`lower(regexp_replace(${withoutScpUser}, '(?:\\.git)?/*$', ''))`;
}

/**
 * Whether an environment contains a repository: the V1 identity columns match,
 * or `repositories` contains an entry with the same identity. Containment uses
 * the match keys only, so a renamed Bitbucket repository still matches by UUID.
 */
export function environmentContainsRepository(repository: EnvironmentRepositoryIdentity): SQL {
  const match = repositoryMatch(repository);
  const probe = {
    platform: match.platform,
    ...Object.fromEntries(
      match.columns.map(({ column, value }) => [ENTRY_KEY_OF_COLUMN[column], value])
    ),
  };
  const v1Identity = and(
    eq(cloud_agent_environments.platform, match.platform),
    ...match.columns.map(({ column, value }) => {
      if (column === 'gitlab_clone_url') {
        const storedCloneUrl = sql`${cloud_agent_environments.gitlab_clone_url}`;
        return sql`${gitlabCloneUrlIdentitySql(storedCloneUrl)} = ${value}`;
      }
      return eq(cloud_agent_environments[column], value);
    })
  );
  const gitlabEntryIdentity = gitlabCloneUrlIdentitySql(sql`entry->>'gitlabCloneUrl'`);
  const gitlabValue = match.columns[0]?.value ?? '';
  const v2Containment =
    match.platform === 'gitlab'
      ? sql`exists (
          select 1
          from jsonb_array_elements(
            coalesce(${cloud_agent_environments.repositories}, '[]'::jsonb)
          ) as entry
          where entry->>'platform' = 'gitlab'
            and ${gitlabEntryIdentity} = ${gitlabValue}
        )`
      : sql`${cloud_agent_environments.repositories} @> ${JSON.stringify([probe])}::jsonb`;
  return sql`(${v1Identity} OR ${v2Containment})`;
}

/** The outcome of choosing the environment of a session's launch repository. */
export type EnvironmentSelection =
  | { status: 'match'; environment: CloudAgentEnvironment }
  | { status: 'none' }
  /** Several environments contain the repository and none was requested. */
  | { status: 'conflict'; environments: { id: string; name: string }[] }
  /** The requested environment does not exist for this owner. */
  | { status: 'requested-not-found' }
  /** The requested environment exists for this owner but lacks the repository. */
  | { status: 'requested-without-repository' };
