import 'server-only';

import {
  type AutoMergeMethod,
  type MergeMethod,
  type ReactionContent,
  type ReviewEvent,
  type ReviewSide,
} from '@kilocode/app-shared/pr-review';

export {
  AUTO_MERGE_METHODS,
  AutoMergeMethodSchema,
  CommentPositionSchema,
  MERGE_METHODS,
  MergeMethodSchema,
  REACTION_CONTENTS,
  ReactionContentSchema,
  REVIEW_EVENTS,
  ReviewEventSchema,
  ReviewSideSchema,
} from '@kilocode/app-shared/pr-review';
export type {
  AutoMergeMethod,
  CommentPosition,
  MergeMethod,
  ReactionContent,
  ReviewEvent,
  ReviewSide,
} from '@kilocode/app-shared/pr-review';

// Pure input builders — return the typed values the procedures will hand to
// Octokit. They exist so Zod parsing and GraphQL variable construction can be
// unit-tested without spinning up an Octokit instance.

// `pulls.createReviewComment` body. `commitSha` pins the comment to a specific
// commit, matching what the mobile overview already has on hand.
export type CreateReviewCommentInput = {
  owner: string;
  repo: string;
  number: number;
  body: string;
  commitSha: string;
  path: string;
  line: number;
  side: ReviewSide;
  startLine?: number;
  startSide?: ReviewSide;
};

export function buildCreateReviewCommentParams(input: CreateReviewCommentInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.number,
    body: input.body,
    commit_id: input.commitSha,
    path: input.path,
    line: input.line,
    side: input.side,
    ...(input.startLine !== undefined ? { start_line: input.startLine } : {}),
    ...(input.startSide !== undefined ? { start_side: input.startSide } : {}),
  };
}

// `pulls.createReplyForReviewComment` body.
export type ReplyToCommentInput = {
  owner: string;
  repo: string;
  number: number;
  commentId: number;
  body: string;
};

export function buildReplyToCommentParams(input: ReplyToCommentInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.number,
    comment_id: input.commentId,
    body: input.body,
  };
}

// `pulls.updateReviewComment` / `issues.updateComment` body. Both endpoints
// take the same field names, so ONE builder feeds both call sites.
export type UpdateCommentParamsInput = {
  owner: string;
  repo: string;
  commentId: number;
  body: string;
};

export function buildUpdateCommentParams(input: UpdateCommentParamsInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    comment_id: input.commentId,
    body: input.body,
  };
}

// `pulls.deleteReviewComment` / `issues.deleteComment` body. Same reasoning:
// one builder for both endpoints.
export type DeleteCommentParamsInput = {
  owner: string;
  repo: string;
  commentId: number;
};

export function buildDeleteCommentParams(input: DeleteCommentParamsInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    comment_id: input.commentId,
  };
}

// `pulls.createReview` body. The mobile client queues a small batch of
// comments and submits them in one call together with an event.
export type SubmitReviewInput = {
  owner: string;
  repo: string;
  number: number;
  event: ReviewEvent;
  body?: string;
  commitSha: string;
  comments?: ReadonlyArray<{
    path: string;
    line: number;
    side: ReviewSide;
    startLine?: number;
    startSide?: ReviewSide;
    body: string;
  }>;
};

export function buildSubmitReviewParams(input: SubmitReviewInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.number,
    event: input.event,
    commit_id: input.commitSha,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.comments && input.comments.length > 0
      ? {
          comments: input.comments.map(c => ({
            path: c.path,
            line: c.line,
            side: c.side,
            ...(c.startLine !== undefined ? { start_line: c.startLine } : {}),
            ...(c.startSide !== undefined ? { start_side: c.startSide } : {}),
            body: c.body,
          })),
        }
      : {}),
  };
}

// `pulls.merge` body. The client supplies `headRef` + `isCrossRepo` so we
// don't need an extra round-trip to discover whether the head lives in the
// same repo (and therefore whether `git.deleteRef` is permitted).
export type MergePullRequestInput = {
  owner: string;
  repo: string;
  number: number;
  method: MergeMethod;
  commitTitle?: string;
  commitMessage?: string;
  deleteBranch: boolean;
  expectedHeadSha: string;
  headRef: string;
  isCrossRepo: boolean;
};

// Narrowed view used by the GitHub-API param builder — the merge call only
// needs the fields GitHub accepts; the extra context (`deleteBranch`/`headRef`
// /`isCrossRepo`) is consumed by the procedure after `pulls.merge` succeeds.
export type BuildMergePullRequestParamsInput = {
  owner: string;
  repo: string;
  number: number;
  method: MergeMethod;
  commitTitle?: string;
  commitMessage?: string;
  expectedHeadSha: string;
};

export function buildMergePullRequestParams(input: BuildMergePullRequestParamsInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.number,
    merge_method: input.method,
    sha: input.expectedHeadSha,
    ...(input.commitTitle !== undefined ? { commit_title: input.commitTitle } : {}),
    ...(input.commitMessage !== undefined ? { commit_message: input.commitMessage } : {}),
  };
}

// `pulls.updateBranch` body.
export type UpdateBranchInput = {
  owner: string;
  repo: string;
  number: number;
  expectedHeadSha: string;
};

export function buildUpdateBranchParams(input: UpdateBranchInput) {
  return {
    owner: input.owner,
    repo: input.repo,
    pull_number: input.number,
    expected_head_sha: input.expectedHeadSha,
  };
}

// `git.deleteRef` body for best-effort branch delete after a successful merge.
export function buildDeleteRefParams(input: { owner: string; repo: string; headRef: string }) {
  return {
    owner: input.owner,
    repo: input.repo,
    ref: `heads/${input.headRef}`,
  };
}

// GraphQL variable builders — return the plain variable object so callers can
// hand it directly to `octokit.request('POST /graphql', { query, ...vars })`.

export function buildEnableAutoMergeVariables(input: {
  prNodeId: string;
  method: AutoMergeMethod;
  commitTitle?: string;
  commitMessage?: string;
}) {
  return {
    input: {
      pullRequestId: input.prNodeId,
      mergeMethod: input.method,
      ...(input.commitTitle !== undefined ? { commitHeadline: input.commitTitle } : {}),
      ...(input.commitMessage !== undefined ? { commitBody: input.commitMessage } : {}),
    },
  };
}

export function buildDisableAutoMergeVariables(input: { prNodeId: string }) {
  return { input: { pullRequestId: input.prNodeId } };
}

export function buildResolveThreadVariables(input: { threadId: string }) {
  return { input: { threadId: input.threadId } };
}

export function buildUnresolveThreadVariables(input: { threadId: string }) {
  return { input: { threadId: input.threadId } };
}

export function buildAddReactionVariables(input: {
  commentNodeId: string;
  content: ReactionContent;
}) {
  return { input: { subjectId: input.commentNodeId, content: input.content } };
}

export function buildRemoveReactionVariables(input: {
  commentNodeId: string;
  content: ReactionContent;
}) {
  return { input: { subjectId: input.commentNodeId, content: input.content } };
}
