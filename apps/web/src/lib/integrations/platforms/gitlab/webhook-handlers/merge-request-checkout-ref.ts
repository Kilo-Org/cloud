export type MergeRequestHeadRef = {
  headRef: string;
  isForkMr: boolean;
};

export type MergeRequestCheckoutRefInput = {
  object_attributes: {
    iid: number;
    source_branch: string;
    source_project_id: number;
    target_project_id: number;
  };
};

/**
 * GitLab keeps the synthetic merge-request ref after the source branch is
 * deleted, so every review checks it out, as GitHub reviews check out
 * `refs/pull/<number>/head`.
 */
export function getGitLabMergeRequestCheckoutRef(mergeRequestIid: number): string {
  return `refs/merge-requests/${mergeRequestIid}/head`;
}

/**
 * Resolve the ref stored on a GitLab MR review for prompts, branch exclusions
 * and commit status fallbacks. It must exist in the target project: a
 * same-project MR names its source branch, while a fork MR uses the
 * merge-request ref because its source branch lives in the fork.
 */
export function resolveMergeRequestHeadRef(
  payload: MergeRequestCheckoutRefInput
): MergeRequestHeadRef {
  const mr = payload.object_attributes;
  const isForkMr = mr.source_project_id !== mr.target_project_id;
  const headRef = isForkMr ? getGitLabMergeRequestCheckoutRef(mr.iid) : mr.source_branch;

  return {
    headRef,
    isForkMr,
  };
}
