/**
 * GitLab merge-request WRITE layer for the provider review surfaces.
 *
 * Every mutation resolves credentials through gitlab-authorization (the
 * instance URL and token are server-derived), fences against the caller's
 * expected head sha where a revision matters, and returns an idempotent-ready
 * `{ done, replayed }` result: `replayed` is true when the provider already
 * holds the target state, so the s4 router can run the call through the
 * operation ledger (github-pr-review-router.ts:762-779) without a duplicate
 * effect. `operationKey` is accepted for that ledger; this layer performs no
 * ledger writes itself.
 */
import 'server-only';

import {
  GITLAB_REVIEW_CAPABILITIES,
  type ProviderReviewCapabilities,
  type ProviderReviewEvent,
  type ProviderReviewInlineAnchor,
  type ProviderReviewInlineComment,
} from '@kilocode/app-shared/provider-review';
import {
  createMRNote,
  fetchGitLabMergeRequest,
  type GitLabDiscussion,
  type GitLabMergeRequestDetail,
} from '@/lib/integrations/platforms/gitlab/adapter';
import {
  authorizeProject,
  classifyGitLabError,
  GitLabReviewError,
  type GitLabProjectAccess,
  type GitLabReviewOwner,
} from './gitlab-authorization';
import { getGitLabDiscussionState } from './gitlab-discussion';
import { requestGitLabJson } from './gitlab-http';

/** The MR a write acts on. `instanceHint` is display/matching only. */
export type GitLabMrTarget = {
  owner: GitLabReviewOwner;
  projectPath: string;
  mrIid: number;
  instanceHint?: string;
};

/** Every mutation accepts the router's ledger key and reports its outcome. */
export type GitLabMutationInput = { operationKey?: string };

export type GitLabMutationResult = {
  done: boolean;
  /** True when the provider already held the target state — nothing changed. */
  replayed: boolean;
};

/**
 * The exact reason request-changes is refused: GitLab has no such review
 * event, so callers show this instead of silently falling back to a comment.
 */
export const GITLAB_REQUEST_CHANGES_UNSUPPORTED_REASON =
  'GitLab merge requests do not support request-changes reviews. Post a comment instead.';

/**
 * The stale-head fence reason, shared with classifyGitLabStatus so a locally
 * detected moved head and a provider 409 read identically on mobile.
 */
export const GITLAB_STALE_HEAD_REASON =
  'The merge request changed since it was loaded. Reload the merge request and try again.';

/**
 * The exact reason arming auto-merge is refused on an MR without an active
 * pipeline: GitLab's merge endpoint with `merge_when_pipeline_succeeds` and
 * no waiting pipeline merges immediately, so arming must never take that
 * fall-through path.
 */
export const GITLAB_AUTO_MERGE_NO_PIPELINE_REASON =
  'GitLab arms auto-merge only while a pipeline is running. This merge request has no running pipeline. Start a pipeline, then try again.';

/**
 * The GitLab capability list for review surfaces. The shared constant already
 * excludes `request_changes` from `reviewEvents` (the provider has no such
 * event), so this route and the mobile fixture stay aligned with it.
 */
export const GITLAB_MR_REVIEW_CAPABILITIES: ProviderReviewCapabilities = GITLAB_REVIEW_CAPABILITIES;

/**
 * Pipeline states that can still succeed. Any other state (no pipeline, a
 * terminal state, a manual one) means GitLab's merge endpoint would merge
 * immediately instead of waiting, so auto-merge cannot be armed on it.
 */
const GITLAB_ACTIVE_PIPELINE_STATUSES = new Set([
  'created',
  'waiting_for_resource',
  'waiting',
  'pending',
  'running',
  'scheduled',
  'preparing',
  'completing',
]);

function hasActivePipeline(mr: GitLabMergeRequestDetail): boolean {
  return (
    typeof mr.head_pipeline?.status === 'string' &&
    GITLAB_ACTIVE_PIPELINE_STATUSES.has(mr.head_pipeline.status)
  );
}

async function targetAccess(target: GitLabMrTarget): Promise<GitLabProjectAccess> {
  return authorizeProject(target.owner, target.projectPath, target.instanceHint);
}

function mrPath(access: GitLabProjectAccess, mrIid: number): string {
  return `/api/v4/projects/${encodeURIComponent(access.projectPath)}/merge_requests/${mrIid}`;
}

/**
 * The MR's diff refs, fetched server-side through the authorized access. A
 * diff discussion positions against base/start/head, so an anchored comment
 * can only be built from the revision the provider reports right now.
 */
type GitLabDiffRefs = { base_sha: string; head_sha: string; start_sha: string };

async function fetchMrDiffRefs(
  access: GitLabProjectAccess,
  mrIid: number
): Promise<GitLabDiffRefs> {
  const mr = await fetchGitLabMergeRequest({
    accessToken: access.accessToken,
    projectId: access.projectPath,
    mrIid,
    instanceUrl: access.instanceUrl,
  });
  const refs = mr.diff_refs;
  if (!refs?.base_sha || !refs.head_sha || !refs.start_sha) {
    throw new GitLabReviewError(
      'bad_request',
      'The merge request has no diff positions to anchor a comment to.'
    );
  }
  return refs;
}

/**
 * The GitLab text position for one anchor: the current diff refs plus the
 * anchored path/line. RIGHT anchors the new side (`new_line`), LEFT the old
 * side (`old_line`). A `startLine` range is NOT sent as an `old_line` beside
 * the `new_line`: GitLab reads that pair as one changed-line relation, so a
 * range on added lines (no old-side counterpart) 400s. A range anchors its
 * end line on the tapped side; the range stays in the ledger key and the
 * pending list, not in the provider position.
 */
function buildTextPosition(
  refs: GitLabDiffRefs,
  anchor: ProviderReviewInlineAnchor
): Record<string, unknown> {
  const position: Record<string, unknown> = {
    position_type: 'text',
    base_sha: refs.base_sha,
    start_sha: refs.start_sha,
    head_sha: refs.head_sha,
    new_path: anchor.path,
    old_path: anchor.path,
  };
  if (anchor.side === 'RIGHT') {
    position.new_line = anchor.line;
  } else {
    position.old_line = anchor.line;
  }
  return position;
}

/**
 * The partial-apply reason: an inline discussion committed before a later
 * rejection, so the provider already holds effects a replayed batch would
 * duplicate. The retryable kind keeps the router's ledger row
 * reconcile_pending instead of settling it failed.
 */
const GITLAB_INLINE_PARTIAL_APPLY_REASON =
  'GitLab applied part of this review before the request failed. Check the merge request before retrying.';

/** How many inline discussions one review submission keeps in flight at once. */
const GITLAB_INLINE_DISCUSSION_CONCURRENCY = 4;

/**
 * Classify one submitReview failure. A position outside the diff (400) is a
 * clean deterministic refusal only while nothing has committed: the failed
 * settle lets the client rotate its operation key and a fresh intent re-posts
 * the whole batch. Once any inline discussion is live every later failure —
 * mid-batch or the approval/summary step — is a partial apply, so it reports
 * the retryable kind and the router reconciles instead of replaying.
 */
function classifySubmitFailure(error: unknown, inlineCommitted: boolean): GitLabReviewError {
  const classified = classifyGitLabError(error);
  if (inlineCommitted && !classified.retryable) {
    return new GitLabReviewError('retryable', GITLAB_INLINE_PARTIAL_APPLY_REASON);
  }
  return classified;
}

/**
 * Create one diff discussion per anchored comment on the merge request.
 * GitLab rejects a position outside the diff (400), which classifyGitLabError
 * surfaces as a non-retryable bad_request through the existing taxonomy —
 * but only while nothing has committed: a rejection after an earlier
 * discussion committed is a partial apply, reported through the retryable
 * kind so the ledger row stays reconcile_pending and never replays the
 * committed comments as duplicates.
 */
async function createInlineDiscussions(
  access: GitLabProjectAccess,
  mrIid: number,
  anchored: Array<{ anchor: ProviderReviewInlineAnchor; body: string }>
): Promise<void> {
  if (anchored.length === 0) return;
  const refs = await fetchMrDiffRefs(access, mrIid);
  let nextIndex = 0;
  let committed = false;
  let failed = false;
  const errors: unknown[] = [];
  const worker = async () => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= anchored.length) return;
      const item = anchored[index];
      try {
        await requestGitLabJson(access, `${mrPath(access, mrIid)}/discussions`, {
          method: 'POST',
          body: { body: item.body, position: buildTextPosition(refs, item.anchor) },
        });
        committed = true;
      } catch (error) {
        failed = true;
        errors.push(error);
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(GITLAB_INLINE_DISCUSSION_CONCURRENCY, anchored.length) }, () =>
      worker()
    )
  );
  if (!failed) return;
  if (committed) {
    throw new GitLabReviewError('retryable', GITLAB_INLINE_PARTIAL_APPLY_REASON);
  }
  // A sibling's deterministic refusal must not mask an ambiguous failure from
  // another in-flight POST: the ambiguous one may have committed, so a fresh
  // key retry could duplicate it. Prefer the retryable outcome whenever any
  // request failed ambiguously.
  const classified = errors.map(error => classifyGitLabError(error));
  throw classified.find(error => error.retryable) ?? classified[0];
}

/**
 * Post a comment on the merge request. With an `anchor` this creates a real
 * diff discussion positioned in the MR's current diff; without one it posts
 * a top-level project note, byte-identical to the previous behavior.
 */
export async function addComment(
  target: GitLabMrTarget & {
    body: string;
    anchor?: ProviderReviewInlineAnchor;
  } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    if (target.anchor) {
      await createInlineDiscussions(access, target.mrIid, [
        { anchor: target.anchor, body: target.body },
      ]);
    } else {
      await createMRNote(
        access.accessToken,
        access.projectPath,
        target.mrIid,
        target.body,
        access.instanceUrl
      );
    }
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyGitLabError(error);
  }
}

/** Reply inside an existing discussion thread. */
export async function replyToDiscussion(
  target: GitLabMrTarget & {
    discussionId: string;
    body: string;
  } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    await requestGitLabJson(
      access,
      `${mrPath(access, target.mrIid)}/discussions/${encodeURIComponent(target.discussionId)}/notes`,
      { method: 'POST', body: { body: target.body } }
    );
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyGitLabError(error);
  }
}

/**
 * Submit a review. `approve` → POST /approve plus an optional summary note;
 * `comment` → note; `request_changes` is not a GitLab concept and is refused
 * with the exact reason — never a silent fallback to another event. An
 * optional `comments` batch posts real inline diff discussions BEFORE the
 * approval/summary note, so a review carries GitHub-parity inline threads;
 * once any discussion has committed, every failure reports the retryable
 * kind, so the router marks the ledger row reconcile_pending and a same-key
 * retry never re-posts the committed comments as duplicates.
 *
 * `expectedHeadSha` is the revision the reviewer saw: a moved head is refused
 * before anything is written. An approval always sends a `sha` to GitLab, so
 * commits pushed while the review is being written are never approved. Without
 * the caller's fence that `sha` is the head read at the start of the submit.
 */
export async function submitReview(
  target: GitLabMrTarget & {
    event: ProviderReviewEvent;
    expectedHeadSha?: string;
    body?: string;
    comments?: ProviderReviewInlineComment[];
  } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  if (target.event === 'request_changes') {
    throw new GitLabReviewError('bad_request', GITLAB_REQUEST_CHANGES_UNSUPPORTED_REASON);
  }
  const access = await targetAccess(target);
  let inlineCommitted = false;
  try {
    let approvedSha: string | undefined;
    if (target.event === 'approve' || target.expectedHeadSha) {
      const mr = await fetchGitLabMergeRequest({
        accessToken: access.accessToken,
        projectId: access.projectPath,
        mrIid: target.mrIid,
        instanceUrl: access.instanceUrl,
      });
      if (target.expectedHeadSha) requireHeadShaFence(mr, target.expectedHeadSha);
      if (target.event === 'approve' && mr.state !== 'opened') {
        throw new GitLabReviewError('bad_request', 'The merge request is not open.');
      }
      approvedSha = target.expectedHeadSha ?? (mr.diff_refs?.head_sha || mr.sha);
    }
    if (target.comments?.length) {
      await createInlineDiscussions(
        access,
        target.mrIid,
        target.comments.map(comment => ({
          anchor: comment,
          body: comment.body,
        }))
      );
      inlineCommitted = true;
    }
    if (target.event === 'approve') {
      await requestGitLabJson(access, `${mrPath(access, target.mrIid)}/approve`, {
        method: 'POST',
        body: { sha: approvedSha },
      });
      if (target.body) {
        await createMRNote(
          access.accessToken,
          access.projectPath,
          target.mrIid,
          target.body,
          access.instanceUrl
        );
      }
    } else if (target.body) {
      await createMRNote(
        access.accessToken,
        access.projectPath,
        target.mrIid,
        target.body,
        access.instanceUrl
      );
    } else if (!target.comments?.length) {
      throw new GitLabReviewError('bad_request', 'A comment review needs a body.');
    }
    return { done: true, replayed: false };
  } catch (error) {
    throw classifySubmitFailure(error, inlineCommitted);
  }
}

/** Fetch one discussion and read whether its resolvable note is resolved. */
async function fetchDiscussionResolvedState(
  access: GitLabProjectAccess,
  mrIid: number,
  discussionId: string
): Promise<{ resolved: boolean; resolvable: boolean }> {
  const discussion = await requestGitLabJson<GitLabDiscussion>(
    access,
    `${mrPath(access, mrIid)}/discussions/${encodeURIComponent(discussionId)}`
  );
  return getGitLabDiscussionState(discussion?.notes);
}

async function setThreadResolved(
  target: GitLabMrTarget & { discussionId: string } & GitLabMutationInput,
  resolved: boolean
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    const state = await fetchDiscussionResolvedState(access, target.mrIid, target.discussionId);
    if (!state.resolvable) {
      throw new GitLabReviewError('bad_request', 'This discussion cannot be resolved on GitLab.');
    }
    if (state.resolved === resolved) {
      return { done: true, replayed: true };
    }
    await requestGitLabJson(
      access,
      `${mrPath(access, target.mrIid)}/discussions/${encodeURIComponent(target.discussionId)}`,
      { method: 'PUT', query: { resolved } }
    );
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyGitLabError(error);
  }
}

/** Resolve a discussion thread (PUT discussions). */
export async function resolveThread(
  target: GitLabMrTarget & { discussionId: string } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  return setThreadResolved(target, true);
}

/** Un-resolve a discussion thread (PUT discussions). */
export async function unresolveThread(
  target: GitLabMrTarget & { discussionId: string } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  return setThreadResolved(target, false);
}

/**
 * Re-fetch the MR and compare the current head against the caller's fence.
 * A moved head is refused BEFORE any merge call, so a stale revision can
 * never merge another commit or be redirected (requirement 16).
 */
function requireHeadShaFence(mr: GitLabMergeRequestDetail, expectedHeadSha: string): void {
  const currentHead = mr.diff_refs?.head_sha || mr.sha;
  if (currentHead !== expectedHeadSha) {
    throw new GitLabReviewError('stale_head', GITLAB_STALE_HEAD_REASON);
  }
}

/**
 * Merge the MR. The caller's `expectedHeadSha` is re-verified against a fresh
 * fetch and passed to GitLab as `sha`, so the merge can only land the exact
 * revision the reviewer saw. GitLab's merge endpoint accepts only a whole
 * commit message (`squash_commit_message` when `squash` is true, otherwise
 * `merge_commit_message`) and has no separate title parameter, so the sheet's
 * `commitTitle` becomes the message's leading line and `commitMessage` follows
 * as the body.
 */
export async function mergePullRequest(
  target: GitLabMrTarget & {
    expectedHeadSha: string;
    squash?: boolean;
    shouldRemoveSourceBranch?: boolean;
    commitTitle?: string;
    commitMessage?: string;
  } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    const mr = await fetchGitLabMergeRequest({
      accessToken: access.accessToken,
      projectId: access.projectPath,
      mrIid: target.mrIid,
      instanceUrl: access.instanceUrl,
    });
    if (mr.state === 'merged') {
      // The target state already holds: report the replay, run no effect.
      return { done: true, replayed: true };
    }
    requireHeadShaFence(mr, target.expectedHeadSha);
    if (mr.state === 'closed' || mr.state === 'locked') {
      throw new GitLabReviewError('bad_request', 'The merge request is closed.');
    }
    const fullCommitMessage = [target.commitTitle, target.commitMessage]
      .filter((part): part is string => Boolean(part))
      .join('\n\n');
    await requestGitLabJson(access, `${mrPath(access, target.mrIid)}/merge`, {
      method: 'PUT',
      body: {
        sha: target.expectedHeadSha,
        ...(target.squash !== undefined ? { squash: target.squash } : {}),
        ...(target.shouldRemoveSourceBranch !== undefined
          ? { should_remove_source_branch: target.shouldRemoveSourceBranch }
          : {}),
        ...(fullCommitMessage
          ? target.squash
            ? { squash_commit_message: fullCommitMessage }
            : { merge_commit_message: fullCommitMessage }
          : {}),
      },
    });
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyGitLabError(error);
  }
}

/**
 * Enable merge-when-pipeline-succeeds (GitLab's auto-merge) through the merge
 * endpoint: the plain merge-request update endpoint does not accept the
 * attribute, so a PUT there would succeed without arming auto-merge.
 * `expectedHeadSha` is REQUIRED and is sent as `sha` on the merge call, so a
 * moved head can never arm auto-merge on another revision, and arming is
 * refused while the MR has no active pipeline — GitLab would merge
 * immediately in that state. Already-armed reports `replayed`.
 */
export async function enableAutoMerge(
  target: GitLabMrTarget & { expectedHeadSha: string } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    const mr = await fetchGitLabMergeRequest({
      accessToken: access.accessToken,
      projectId: access.projectPath,
      mrIid: target.mrIid,
      instanceUrl: access.instanceUrl,
    });
    // The head fence guards the replay too: an auto-merge armed on another
    // revision must be reported as stale, never as "already holds".
    requireHeadShaFence(mr, target.expectedHeadSha);
    if (mr.merge_when_pipeline_succeeds === true) {
      return { done: true, replayed: true };
    }
    if (!hasActivePipeline(mr)) {
      throw new GitLabReviewError('bad_request', GITLAB_AUTO_MERGE_NO_PIPELINE_REASON);
    }
    await requestGitLabJson(access, `${mrPath(access, target.mrIid)}/merge`, {
      method: 'PUT',
      body: { merge_when_pipeline_succeeds: true, sha: target.expectedHeadSha },
    });
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyGitLabError(error);
  }
}

/**
 * Disable merge-when-pipeline-succeeds through the dedicated cancel endpoint:
 * the plain merge-request update endpoint does not accept the attribute, so
 * a PUT with `false` there would succeed without disarming auto-merge.
 * Already-disabled reports `replayed`; an optional head fence refuses a stale
 * revision. Cancelling arms nothing, so unlike enableAutoMerge the fence is
 * not required here.
 */
export async function disableAutoMerge(
  target: GitLabMrTarget & { expectedHeadSha?: string } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    const mr = await fetchGitLabMergeRequest({
      accessToken: access.accessToken,
      projectId: access.projectPath,
      mrIid: target.mrIid,
      instanceUrl: access.instanceUrl,
    });
    if (target.expectedHeadSha) {
      requireHeadShaFence(mr, target.expectedHeadSha);
    }
    if (mr.merge_when_pipeline_succeeds !== true) {
      return { done: true, replayed: true };
    }
    await requestGitLabJson(
      access,
      `${mrPath(access, target.mrIid)}/cancel_merge_when_pipeline_succeeds`,
      { method: 'POST' }
    );
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyGitLabError(error);
  }
}

/**
 * Delete a project branch. A branch GitLab no longer reports is the target
 * state already, so it reports `replayed` rather than an error.
 */
export async function deleteBranch(
  target: GitLabMrTarget & { branchName: string } & GitLabMutationInput
): Promise<GitLabMutationResult> {
  const access = await targetAccess(target);
  try {
    await requestGitLabJson(
      access,
      `/api/v4/projects/${encodeURIComponent(access.projectPath)}/repository/branches/${encodeURIComponent(target.branchName)}`,
      { method: 'DELETE' }
    );
    return { done: true, replayed: false };
  } catch (error) {
    if (error instanceof GitLabReviewError && error.kind === 'not_found') {
      return { done: true, replayed: true };
    }
    throw error;
  }
}
