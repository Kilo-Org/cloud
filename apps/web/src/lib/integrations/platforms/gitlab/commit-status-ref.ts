import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { fetchGitLabMergeRequest } from './adapter';

/**
 * The ref whose pipeline carries a merge request's Kilo commit status.
 *
 * GitLab matches a status ref exactly against pipeline refs, and the merge
 * request displays and evaluates its own head pipeline. That pipeline can be a
 * merge request pipeline (`refs/merge-requests/<iid>/head`) or a branch
 * pipeline named after the source branch, and one merge request can have
 * either, so the ref a review checks out cannot choose it: fork merge requests
 * and manual reviews check out the merge request ref while the project may run
 * only branch pipelines, and a same-project merge request may run merge request
 * pipelines while its source branch has none.
 *
 * The merge request's head pipeline names the ref to use. Without one, the
 * source branch names the pipeline GitLab creates for the status, which keeps
 * a commit that is also reachable from a protected default branch off that
 * protected pipeline. When the provider cannot be read, the review's stored
 * ref is used so the status is still posted to a resolvable ref.
 */
export async function resolveGitLabCommitStatusRef(args: {
  accessToken: string;
  projectId: string | number;
  mergeRequestIid: number;
  instanceUrl: string;
  fallbackRef: string;
}): Promise<string> {
  try {
    const mergeRequest = await fetchGitLabMergeRequest({
      accessToken: args.accessToken,
      projectId: args.projectId,
      mrIid: args.mergeRequestIid,
      instanceUrl: args.instanceUrl,
    });
    const ref = mergeRequest.head_pipeline?.ref?.trim() || mergeRequest.source_branch?.trim();
    if (ref) return ref;

    logExceptInTest('[resolveGitLabCommitStatusRef] Merge request named no ref', {
      projectId: args.projectId,
      mergeRequestIid: args.mergeRequestIid,
    });
  } catch (error) {
    logExceptInTest(
      '[resolveGitLabCommitStatusRef] Merge request read failed; using the review ref',
      {
        projectId: args.projectId,
        mergeRequestIid: args.mergeRequestIid,
        error: error instanceof Error ? error.message : String(error),
      }
    );
  }

  return args.fallbackRef;
}
