import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { z } from 'zod';

const CachedRepositorySchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().min(1).optional(),
  })
  .strict();

export type ParsedCachedBitbucketRepository = {
  id: string;
  workspaceUuid: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch?: string;
};

export type ParsedCachedBitbucketRepositories = {
  status: 'available';
  repositories: ParsedCachedBitbucketRepository[];
  syncedAt: string;
};

export function belongsToBitbucketWorkspace(fullName: string, workspaceSlug: string): boolean {
  const segments = fullName.split('/');
  return segments.length === 2 && segments[0] === workspaceSlug && segments[1].length > 0;
}

export function parseCachedBitbucketRepositories(
  repositoriesValue: unknown,
  repositoriesSyncedAt: string | null,
  workspace: { uuid: string; slug: string }
): ParsedCachedBitbucketRepositories | null {
  if (repositoriesValue === null || repositoriesSyncedAt === null) return null;
  const repositories = z
    .array(CachedRepositorySchema)
    .max(BITBUCKET_MAX_REPOSITORY_ITEMS)
    .safeParse(repositoriesValue);
  if (!repositories.success) return null;

  const ids = new Set<string>();
  const fullNames = new Set<string>();
  const projected: ParsedCachedBitbucketRepository[] = [];
  for (const repository of repositories.data) {
    if (
      !belongsToBitbucketWorkspace(repository.full_name, workspace.slug) ||
      ids.has(repository.id) ||
      fullNames.has(repository.full_name)
    ) {
      return null;
    }
    ids.add(repository.id);
    fullNames.add(repository.full_name);
    projected.push({
      id: repository.id,
      workspaceUuid: workspace.uuid,
      name: repository.name,
      fullName: repository.full_name,
      private: repository.private,
      defaultBranch: repository.default_branch,
    });
  }

  return {
    status: 'available',
    repositories: projected,
    syncedAt: new Date(repositoriesSyncedAt).toISOString(),
  };
}
