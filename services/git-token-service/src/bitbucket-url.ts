import { BitbucketWorkspaceSlugSchema } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export type BitbucketCloneUrlResult =
  | {
      success: true;
      workspace: string;
      repository: string;
      fullName: string;
    }
  | { success: false; reason: 'invalid_bitbucket_url' };

function normalizePathSegment(value: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }

  if (!BitbucketWorkspaceSlugSchema.safeParse(decoded).success) {
    return null;
  }
  return decoded;
}

export function parseBitbucketCloneUrl(repositoryUrl: string): BitbucketCloneUrlResult {
  const match = /^https:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\.git$/.exec(repositoryUrl);
  if (!match || match[0] !== repositoryUrl) {
    return { success: false, reason: 'invalid_bitbucket_url' };
  }

  const workspace = normalizePathSegment(match[1]);
  const repository = normalizePathSegment(match[2]);
  if (!workspace || !repository) return { success: false, reason: 'invalid_bitbucket_url' };

  return {
    success: true,
    workspace,
    repository,
    fullName: `${workspace}/${repository}`,
  };
}
