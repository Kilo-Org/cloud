import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { fetchGitLabMergeRequest, fetchGitLabMergeRequestPipelines } from './adapter';

/**
 * The ref whose pipeline carries a merge request's Kilo commit status.
 *
 * GitLab matches a status ref exactly against pipeline refs, and the merge
 * request displays and evaluates its own head pipeline. That pipeline can be a
 * merge request pipeline (`refs/merge-requests/<iid>/head`) or a branch
 * pipeline named after the source branch, and one merge request can have
 * either, so the ref a review checks out cannot choose it.
 *
 * Two rules keep the choice correct:
 *
 * - The ref belongs to the commit the status describes. GitLab can still report
 *   the previous head pipeline after a push, and a status for a superseded
 *   commit must clear the pipeline that commit actually ran on. A status for an
 *   earlier commit uses that commit's own merge request pipeline; when there is
 *   none, no ref is sent and GitLab resolves the pipeline as it did before.
 * - The ref resolves in the project the status is posted to. Merge request refs
 *   live in the target project. A plain branch ref only belongs to the target
 *   for a same-project merge request: a fork's branch pipelines run in the
 *   fork, and naming the fork's branch in the target project can select a
 *   protected branch that happens to share its name.
 *
 * A merge request that cannot be read uses the review's stored ref, which is
 * always a ref of the target project.
 */
export async function resolveGitLabCommitStatusRef(args: {
  accessToken: string;
  projectId: string | number;
  mergeRequestIid: number;
  sha: string;
  instanceUrl: string;
  fallbackRef: string;
}): Promise<string | undefined> {
  let mergeRequest: Awaited<ReturnType<typeof fetchGitLabMergeRequest>>;
  try {
    mergeRequest = await fetchGitLabMergeRequest({
      accessToken: args.accessToken,
      projectId: args.projectId,
      mrIid: args.mergeRequestIid,
      instanceUrl: args.instanceUrl,
    });
  } catch (error) {
    logExceptInTest(
      '[resolveGitLabCommitStatusRef] Merge request read failed; using the review ref',
      {
        projectId: args.projectId,
        mergeRequestIid: args.mergeRequestIid,
        sha: args.sha.substring(0, 8),
        error: error instanceof Error ? error.message : String(error),
      }
    );
    return args.fallbackRef;
  }

  const targetProjectId =
    mergeRequest.target_project_id ??
    mergeRequest.project_id ??
    (typeof args.projectId === 'number' ? args.projectId : undefined);
  const isSameProject =
    mergeRequest.source_project_id !== undefined &&
    targetProjectId !== undefined &&
    mergeRequest.source_project_id === targetProjectId;
  const mergeRequestRefPrefix = `refs/merge-requests/${args.mergeRequestIid}/`;

  const refOfPipeline = (
    pipeline: { ref?: string; project_id?: number } | null | undefined
  ): string | undefined => {
    const ref = pipeline?.ref?.trim();
    if (!ref) return undefined;
    const ownerProjectId = pipeline?.project_id;
    if (ownerProjectId !== undefined && targetProjectId !== undefined) {
      return ownerProjectId === targetProjectId ? ref : undefined;
    }
    return ref.startsWith(mergeRequestRefPrefix) || isSameProject ? ref : undefined;
  };

  const readMergeRequestPipelines = async () => {
    try {
      return await fetchGitLabMergeRequestPipelines({
        accessToken: args.accessToken,
        projectId: args.projectId,
        mrIid: args.mergeRequestIid,
        instanceUrl: args.instanceUrl,
      });
    } catch (error) {
      logExceptInTest(
        '[resolveGitLabCommitStatusRef] Merge request pipelines read failed; continuing without them',
        {
          projectId: args.projectId,
          mergeRequestIid: args.mergeRequestIid,
          sha: args.sha.substring(0, 8),
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return undefined;
    }
  };

  // The pipeline of the commit being posted, preferring a merge request
  // pipeline because GitLab orders that pipeline first in the merge request.
  const refForSha = (
    pipelines: Awaited<ReturnType<typeof fetchGitLabMergeRequestPipelines>> | undefined
  ): string | undefined => {
    const refs = (pipelines ?? [])
      .filter(pipeline => pipeline.sha === args.sha)
      .map(pipeline => refOfPipeline(pipeline))
      .filter((ref): ref is string => ref !== undefined);
    return refs.find(ref => ref.startsWith(mergeRequestRefPrefix)) ?? refs[0];
  };

  if (args.sha === mergeRequest.sha) {
    if (mergeRequest.head_pipeline?.sha === args.sha) {
      const headRef = refOfPipeline(mergeRequest.head_pipeline);
      if (headRef) return headRef;
    }
    // GitLab can still report the previous head pipeline after a push, while a
    // pipeline for the posted commit already exists.
    const ownRef = refForSha(await readMergeRequestPipelines());
    if (ownRef) return ownRef;
    if (isSameProject) {
      const sourceBranch = mergeRequest.source_branch?.trim();
      if (sourceBranch) return sourceBranch;
    }
    return undefined;
  }

  return refForSha(await readMergeRequestPipelines());
}
