/**
 * Bitbucket Cloud pull-request WRITE layer for the provider review surfaces.
 *
 * Every mutation resolves credentials through bitbucket-authorization (the
 * workspace identity and token are server-derived), fences against the
 * caller's expected head sha where a revision matters, and returns an
 * idempotent-ready `{ done, replayed }` result: `replayed` is true when the
 * provider already holds the target state, so the s4 router can run the call
 * through the operation ledger without a duplicate effect. `operationKey` is
 * accepted for that ledger; this layer performs no ledger writes itself.
 */
import 'server-only';

import { z } from 'zod';
import type {
  ProviderReviewCapabilities,
  ProviderReviewEvent,
  ProviderReviewInlineAnchor,
  ProviderReviewInlineComment,
} from '@kilocode/app-shared/provider-review';
import { BITBUCKET_REVIEW_CAPABILITIES } from '@kilocode/app-shared/provider-review';
import {
  authorizeRepository,
  BITBUCKET_STALE_HEAD_REASON,
  classifyBitbucketError,
  BitbucketReviewError,
  type BitbucketRepositoryAccess,
  type BitbucketReviewOwner,
} from './bitbucket-authorization';
import {
  BitbucketPullRequestBaseSchema,
  BitbucketTaskSchema,
  fetchPage,
  invalidateTaskEvidenceCache,
  requestBitbucketJson,
  repositoryPathGuard,
} from './bitbucket-read';

/**
 * The Bitbucket capability list for review surfaces. It reuses the shared
 * s1 constant: auto-merge and reactions are explicit provider limitations,
 * never missing code, and request-changes IS a Bitbucket review event.
 */
export const BITBUCKET_PR_REVIEW_CAPABILITIES: ProviderReviewCapabilities =
  BITBUCKET_REVIEW_CAPABILITIES;

/**
 * The exact reason auto-merge is refused: Bitbucket Cloud has no merge-when-
 * ready API, so callers show this instead of a fake scheduling affordance.
 */
export const BITBUCKET_AUTO_MERGE_UNSUPPORTED_REASON =
  BITBUCKET_REVIEW_CAPABILITIES.autoMerge.reason;

/** The exact reason reactions are refused on Bitbucket Cloud. */
export const BITBUCKET_REACTIONS_UNSUPPORTED_REASON =
  BITBUCKET_REVIEW_CAPABILITIES.reactions.reason;

/**
 * The exact reason thread resolution is refused when the thread has no task:
 * Bitbucket Cloud only exposes resolution through comment tasks.
 */
export const BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON =
  'Bitbucket Cloud does not expose thread resolution for inline threads without tasks';

/** The PR a write acts on. */
export type BitbucketPrTarget = {
  owner: BitbucketReviewOwner;
  workspace: string;
  repoSlug: string;
  prId: number;
};

/** Every mutation accepts the router's ledger key and reports its outcome. */
export type BitbucketMutationInput = { operationKey?: string };

export type BitbucketMutationResult = {
  done: boolean;
  /** True when the provider already held the target state — nothing changed. */
  replayed: boolean;
};

/**
 * The comment fetch is an existence check only: Bitbucket comment payloads
 * carry no task count, so thread resolution never reads one.
 */
const BitbucketCommentWriteSchema = z.object({
  id: z.number(),
});

/** The task collection walk when resolving a thread: bound the page follow. */
const MAX_TASK_COLLECTION_PAGES = 10;

/** How many inline comments one review submission keeps in flight at once. */
const SUBMIT_REVIEW_INLINE_CONCURRENCY = 5;

function prPath(access: BitbucketRepositoryAccess, prId: number): string {
  return `/2.0/repositories/${encodeURIComponent(access.workspace.slug)}/${encodeURIComponent(access.repository.slug)}/pullrequests/${prId}`;
}

async function targetAccess(target: BitbucketPrTarget): Promise<BitbucketRepositoryAccess> {
  return authorizeRepository(target.owner, target.workspace, target.repoSlug);
}

/**
 * The account id Bitbucket attributes to this token's actions: the connected
 * workspace's uuid, resolved server-side by the authorization layer. A
 * workspace access token cannot resolve an account itself (`/2.0/user`
 * answers 403 — the same limit the inbox documents), so the server-derived
 * workspace uuid is the only participant id this layer can use.
 */
function ownAccountId(access: BitbucketRepositoryAccess): string {
  return access.workspace.uuid;
}

/**
 * The Bitbucket `inline` block for one anchor: RIGHT anchors the destination
 * line (`to`), LEFT the source line (`from`). `from`/`to` are source-side and
 * destination-side line numbers, not a one-sided range — sending
 * `from: startLine` for a RIGHT range would anchor an unrelated source line,
 * and a LEFT range would invent a new-side line. So a `startLine` range
 * anchors its end line on the tapped side; the range stays in the pending
 * list and the ledger key, not in the provider position.
 */
function buildInlinePosition(anchor: ProviderReviewInlineAnchor): Record<string, unknown> {
  return anchor.side === 'RIGHT'
    ? { path: anchor.path, to: anchor.line }
    : { path: anchor.path, from: anchor.line };
}

/**
 * Post a comment on the pull request. With an `anchor` this creates a real
 * inline comment on the diff position; without one it posts a top-level
 * comment, byte-identical to the previous behavior.
 */
export async function addComment(
  target: BitbucketPrTarget & {
    body: string;
    anchor?: ProviderReviewInlineAnchor;
  } & BitbucketMutationInput
): Promise<BitbucketMutationResult> {
  const access = await targetAccess(target);
  try {
    await requestBitbucketJson(access, `${prPath(access, target.prId)}/comments`, {
      method: 'POST',
      body: {
        content: { raw: target.body },
        ...(target.anchor ? { inline: buildInlinePosition(target.anchor) } : {}),
      },
    });
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyBitbucketError(error);
  }
}

/** Reply inside an existing comment thread. */
export async function replyToComment(
  target: BitbucketPrTarget & {
    commentId: string;
    body: string;
  } & BitbucketMutationInput
): Promise<BitbucketMutationResult> {
  const parentId = Number(target.commentId);
  if (!Number.isInteger(parentId) || parentId <= 0) {
    throw new BitbucketReviewError('bad_request', 'The comment to reply to could not be found.');
  }
  const access = await targetAccess(target);
  try {
    await requestBitbucketJson(access, `${prPath(access, target.prId)}/comments`, {
      method: 'POST',
      body: { content: { raw: target.body }, parent: { id: parentId } },
    });
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyBitbucketError(error);
  }
}

/**
 * The partial-apply reason: an inline comment committed before a later
 * rejection, so the provider already holds effects a replayed batch would
 * duplicate. The retryable kind keeps the router's ledger row
 * reconcile_pending instead of settling it failed.
 */
const BITBUCKET_INLINE_PARTIAL_APPLY_REASON =
  'Bitbucket applied part of this review before the request failed. Check the pull request before retrying.';

/**
 * Submit a review. `approve` → PUT participants/{account_id} with
 * `state: 'approved'`; `request_changes` → `state: 'changes_requested'`;
 * `comment` → clear the caller's own approval state. An optional body is
 * posted as a comment alongside the review state. An optional `comments`
 * batch posts real inline comments on the diff BEFORE the review state and
 * the summary comment, so a review carries GitHub-parity inline threads;
 * once any inline comment has committed, every failure reports the
 * retryable kind, so the router marks the ledger row reconcile_pending and
 * a same-key retry never re-posts the committed comments as duplicates.
 */
export async function submitReview(
  target: BitbucketPrTarget & {
    event: ProviderReviewEvent;
    body?: string;
    comments?: ProviderReviewInlineComment[];
    expectedHeadSha?: string;
  } & BitbucketMutationInput
): Promise<BitbucketMutationResult> {
  if (target.event === 'comment' && !target.body && !target.comments?.length) {
    throw new BitbucketReviewError('bad_request', 'A comment review needs a body.');
  }
  const access = await targetAccess(target);
  let inlineCommitted = false;
  try {
    const comments = target.comments ?? [];
    // Bitbucket Cloud's participants/approve endpoint accepts no revision
    // field, so the head fence is a preflight read before any write (matching
    // mergePullRequest). When the caller supplies an expected head, every
    // event binds itself to it; an approval always verifies the PR is OPEN
    // and falls back to the head read at submit start, failing closed if no
    // head SHA is available.
    let fencedHeadSha: string | undefined;
    if (target.event === 'approve' || target.expectedHeadSha) {
      const pr = BitbucketPullRequestBaseSchema.parse(
        await requestBitbucketJson(access, prPath(access, target.prId))
      );
      if (target.event === 'approve' && pr.state !== 'OPEN') {
        throw new BitbucketReviewError('bad_request', 'The pull request is closed.');
      }
      if (target.expectedHeadSha) {
        requireHeadShaFence(pr, target.expectedHeadSha);
        fencedHeadSha = target.expectedHeadSha;
      }
      if (target.event === 'approve' && !fencedHeadSha) {
        fencedHeadSha = pr.source?.commit?.hash || undefined;
        if (!fencedHeadSha) {
          throw new BitbucketReviewError('stale_head', BITBUCKET_STALE_HEAD_REASON);
        }
      }
    }
    const postInline = (comment: ProviderReviewInlineComment) =>
      requestBitbucketJson(access, `${prPath(access, target.prId)}/comments`, {
        method: 'POST',
        body: {
          content: { raw: comment.body },
          inline: buildInlinePosition(comment),
        },
      });

    // Post the first inline comment on its own: a deterministic rejection
    // stops the batch before any sibling is launched, preserving the
    // non-retryable error and avoiding orphaned comments.
    if (comments.length > 0) {
      await postInline(comments[0]);
      inlineCommitted = true;
    }

    if (comments.length > 1) {
      let nextIndex = 1;
      let inlineFailed = false;
      let firstInlineError: unknown;
      const postInlineBatch = async (): Promise<void> => {
        while (!inlineFailed) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= comments.length) return;
          try {
            await postInline(comments[index]);
            inlineCommitted = true;
          } catch (error) {
            // Stop scheduling new comments, but keep awaiting the requests
            // already in flight so any committed comment is observed before
            // deciding whether the failure is a partial apply. Use a boolean
            // sentinel so any rejection value, including null, is tracked.
            if (!inlineFailed) {
              inlineFailed = true;
              firstInlineError = error;
            }
            return;
          }
        }
      };
      const workers = Math.min(SUBMIT_REVIEW_INLINE_CONCURRENCY, comments.length - 1);
      await Promise.all(Array.from({ length: workers }, () => postInlineBatch()));
      if (inlineFailed) throw firstInlineError;
    }

    // Re-check the fenced head immediately before the participant write: if
    // the head moved while inline comments were posting, skip the review
    // state and summary. An approval also re-verifies the PR is still OPEN,
    // since merging does not change the source head. The catch below
    // classifies this as a partial apply, so a retry never re-posts the
    // committed inline comments.
    if (
      comments.length > 0 &&
      fencedHeadSha &&
      (target.event !== 'comment' || Boolean(target.body))
    ) {
      const currentPr = BitbucketPullRequestBaseSchema.parse(
        await requestBitbucketJson(access, prPath(access, target.prId))
      );
      if (target.event === 'approve' && currentPr.state !== 'OPEN') {
        throw new BitbucketReviewError('bad_request', 'The pull request is closed.');
      }
      requireHeadShaFence(currentPr, fencedHeadSha);
    }

    const accountId = await ownAccountId(access);
    const state =
      target.event === 'approve'
        ? 'approved'
        : target.event === 'request_changes'
          ? 'changes_requested'
          : null;
    await requestBitbucketJson(
      access,
      `${prPath(access, target.prId)}/participants/${encodeURIComponent(accountId)}`,
      { method: 'PUT', body: { state } }
    );
    if (target.body) {
      await requestBitbucketJson(access, `${prPath(access, target.prId)}/comments`, {
        method: 'POST',
        body: { content: { raw: target.body } },
      });
    }
    return { done: true, replayed: false };
  } catch (error) {
    const classified = classifyBitbucketError(error);
    // Once an inline comment is live, every later failure — mid-batch or
    // the state/summary step — is a partial apply: reconcile, never settle
    // failed (see BITBUCKET_INLINE_PARTIAL_APPLY_REASON).
    if (inlineCommitted) {
      throw new BitbucketReviewError('retryable', BITBUCKET_INLINE_PARTIAL_APPLY_REASON);
    }
    throw classified;
  }
}

/** One page of the PR's task collection for a thread's comment. */
async function fetchCommentTaskPage(
  access: BitbucketRepositoryAccess,
  prId: number,
  cursor: string | undefined
): Promise<Awaited<ReturnType<typeof fetchPage>>> {
  return fetchPage(
    access,
    `${prPath(access, prId)}/tasks`,
    `bitbucket-tasks:${access.repository.fullName}#${prId}`,
    cursor,
    repositoryPathGuard(access),
    { pagelen: 100 }
  );
}

/**
 * Walk the PR's task collection for the comment's first task matching
 * `predicate`. The collection is paginated with opaque `next` URLs: follow
 * every page (the same guarded, identity-bound page fetch the read layer
 * uses) and remember whether any task belongs to the comment, because the
 * decision needs all three outcomes: matching task found → mutate it; tasks
 * seen but none matching → the target state already holds; no task for the
 * comment at all → the capability reason.
 */
async function findCommentTask(
  access: BitbucketRepositoryAccess,
  prId: number,
  commentId: number,
  predicate: (task: z.infer<typeof BitbucketTaskSchema>) => boolean,
  firstPageResult?: PromiseSettledResult<Awaited<ReturnType<typeof fetchPage>>>
): Promise<{
  task: z.infer<typeof BitbucketTaskSchema> | null;
  sawTaskForComment: boolean;
  exhausted: boolean;
}> {
  let task: z.infer<typeof BitbucketTaskSchema> | null = null;
  let sawTaskForComment = false;
  let cursor: string | undefined = undefined;
  let exhausted = true;
  try {
    for (let pageIndex = 0; pageIndex < MAX_TASK_COLLECTION_PAGES; pageIndex++) {
      let page: Awaited<ReturnType<typeof fetchPage>>;
      if (pageIndex === 0 && firstPageResult) {
        if (firstPageResult.status === 'rejected') throw firstPageResult.reason;
        page = firstPageResult.value;
      } else {
        page = await fetchCommentTaskPage(access, prId, cursor);
      }
      for (const value of page.values) {
        const parsed = BitbucketTaskSchema.safeParse(value);
        if (!parsed.success) continue;
        if (parsed.data.comment?.id !== commentId) continue;
        sawTaskForComment = true;
        if (predicate(parsed.data)) {
          task = parsed.data;
          break;
        }
      }
      if (task) break;
      if (!page.nextCursor) {
        exhausted = true;
        break;
      }
      exhausted = false;
      cursor = page.nextCursor;
    }
  } catch (error) {
    if (error instanceof BitbucketReviewError && error.kind === 'not_found') {
      throw new BitbucketReviewError('bad_request', BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON);
    }
    throw error;
  }
  return { task, sawTaskForComment, exhausted };
}

/**
 * The root comment id a thread action targets. A thread id is the root
 * comment's id; a reply fragment whose root was served on an earlier comments
 * page is namespaced `root:firstReplyId` (see bitbucket-read), so the id
 * stays unique across pages while the action still resolves the root.
 */
function threadRootCommentId(threadId: string): number | null {
  const root = Number(threadId.split(':', 1)[0]);
  return Number.isInteger(root) && root > 0 ? root : null;
}

/** The two thread-task transitions this layer performs on a comment's task. */
type ThreadTaskMode = 'resolve' | 'unresolve';

const THREAD_TASK_MODES: Record<
  ThreadTaskMode,
  {
    /** Which task on the comment the mode mutates; the rest is the replay. */
    matches: (task: z.infer<typeof BitbucketTaskSchema>) => boolean;
    /** The reason a bounded walk could not find that task. */
    tooLargeMessage: string;
    /** The provider enum `PUT .../tasks/{id}` reads. */
    state: 'RESOLVED' | 'UNRESOLVED';
  }
> = {
  resolve: {
    matches: candidate => candidate.resolved_on == null,
    tooLargeMessage: 'The Bitbucket task list is too large to resolve this thread. Try again.',
    state: 'RESOLVED',
  },
  unresolve: {
    matches: candidate => candidate.resolved_on != null,
    tooLargeMessage: 'The Bitbucket task list is too large to reopen this thread. Try again.',
    state: 'UNRESOLVED',
  },
};

/**
 * Move the root comment's task into the mode's target state. Bitbucket
 * comments carry no task count, so the decision comes from the
 * task-collection walk alone: a task the mode matches is PUT into its state,
 * a comment whose tasks all sit in that state reports the replay, and a
 * thread without any task is refused with the explicit capability reason —
 * never a silent fallback.
 */
async function setThreadTaskState(
  target: BitbucketPrTarget & { threadId: string } & BitbucketMutationInput,
  mode: ThreadTaskMode
): Promise<BitbucketMutationResult> {
  const commentId = threadRootCommentId(target.threadId);
  if (commentId === null) {
    throw new BitbucketReviewError('not_found', 'This discussion thread could not be found.');
  }
  const { matches, tooLargeMessage, state } = THREAD_TASK_MODES[mode];
  const access = await targetAccess(target);
  try {
    // The comment fetch is an existence check only: a missing comment 404s
    // into a non-retryable not_found before the task walk runs. It overlaps
    // only the first task-page fetch; later pages wait for the comment check
    // so a missing comment never starts the full collection walk.
    const [commentResult, firstTaskPageResult] = await Promise.allSettled([
      requestBitbucketJson(access, `${prPath(access, target.prId)}/comments/${commentId}`),
      fetchCommentTaskPage(access, target.prId, undefined),
    ]);
    if (commentResult.status === 'rejected') throw commentResult.reason;
    BitbucketCommentWriteSchema.parse(commentResult.value);

    const { task, sawTaskForComment, exhausted } = await findCommentTask(
      access,
      target.prId,
      commentId,
      matches,
      firstTaskPageResult
    );
    if (!task) {
      if (!exhausted) {
        // The collection paginated past the walk bound without ever showing
        // a task in the mode's target state: report a retryable failure
        // instead of claiming an unverified state.
        throw new BitbucketReviewError('retryable', tooLargeMessage);
      }
      if (sawTaskForComment) {
        // Every one of the comment's tasks already sits in the target state.
        return { done: true, replayed: true };
      }
      // No task exists for this comment, so the provider exposes no
      // resolution affordance at all.
      throw new BitbucketReviewError('bad_request', BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON);
    }
    await requestBitbucketJson(access, `${prPath(access, target.prId)}/tasks/${task.id}`, {
      method: 'PUT',
      // Bitbucket expresses task resolution through the `state` enum, not a
      // boolean: `PUT .../tasks/{id}` silently ignores an unknown `resolved`
      // key and still answers 200, so `{ resolved: true }` was a no-op that
      // reported success while the task stayed open. Reopening is the mirror:
      // `{ resolved: false }` left the task resolved while reporting done.
      body: { state },
    });
    invalidateTaskEvidenceCache(access, target.prId);
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyBitbucketError(error);
  }
}

/**
 * Resolve a thread by resolving the root comment's task: an unresolved task
 * on the comment is resolved, a fully resolved set of tasks reports the
 * replay, and a thread without any task is refused with the capability
 * reason.
 */
export async function resolveThread(
  target: BitbucketPrTarget & { threadId: string } & BitbucketMutationInput
): Promise<BitbucketMutationResult> {
  return setThreadTaskState(target, 'resolve');
}

/**
 * Un-resolve a thread by reopening the root comment's resolved task — the
 * mirror of resolveThread.
 */
export async function unresolveThread(
  target: BitbucketPrTarget & { threadId: string } & BitbucketMutationInput
): Promise<BitbucketMutationResult> {
  return setThreadTaskState(target, 'unresolve');
}

/**
 * Re-fetch the PR and compare the current head against the caller's fence.
 * A moved head is refused BEFORE any merge call, so an already-stale revision
 * is never merged.
 *
 * This read is a PREFLIGHT, not an atomic precondition: Bitbucket Cloud's
 * merge endpoint
 * (POST /repositories/{workspace}/{repo_slug}/pullrequests/{pull_request_id}/merge)
 * accepts no revision field — its `pullrequest_merge_parameters` carries only
 * `type`, `message`, `close_source_branch`, and `merge_strategy` — so this
 * layer cannot pin the merge to `expectedHeadSha` the way GitLab's `sha` and
 * GitHub's `sha` do. The merge request itself is the authoritative ref check:
 * Bitbucket re-validates the refs while merging and answers 409 ("Unable to
 * merge because one of the refs involved changed while attempting to merge"),
 * which `classifyBitbucketStatus` surfaces as `stale_head`.
 */
function requireHeadShaFence(
  pr: z.infer<typeof BitbucketPullRequestBaseSchema>,
  expectedHeadSha: string
): void {
  const currentHead = pr.source?.commit?.hash ?? '';
  if (currentHead !== expectedHeadSha) {
    throw new BitbucketReviewError('stale_head', BITBUCKET_STALE_HEAD_REASON);
  }
}

/**
 * Merge the pull request. `closeSourceBranch` is honored.
 *
 * `expectedHeadSha` is re-verified against a fresh fetch BEFORE any merge
 * call, which refuses a head that already moved. It is NOT an atomic fence:
 * Bitbucket Cloud exposes no client-supplied revision on its merge endpoint,
 * so the merge request's own ref re-validation (409 → `stale_head`, via
 * `classifyBitbucketStatus`) is what this layer can rely on, and it does not
 * assert the preflight guarantees only the reviewed revision can land.
 */
export async function mergePullRequest(
  target: BitbucketPrTarget & {
    expectedHeadSha: string;
    closeSourceBranch?: boolean;
    commitMessage?: string;
  } & BitbucketMutationInput
): Promise<BitbucketMutationResult> {
  const access = await targetAccess(target);
  try {
    const pr = BitbucketPullRequestBaseSchema.parse(
      await requestBitbucketJson(access, prPath(access, target.prId))
    );
    if (pr.state === 'MERGED') {
      // The target state already holds: report the replay, run no effect.
      return { done: true, replayed: true };
    }
    requireHeadShaFence(pr, target.expectedHeadSha);
    if (pr.state !== 'OPEN') {
      throw new BitbucketReviewError('bad_request', 'The pull request is closed.');
    }
    await requestBitbucketJson(access, `${prPath(access, target.prId)}/merge`, {
      method: 'POST',
      body: {
        close_source_branch: target.closeSourceBranch ?? false,
        // Bitbucket's merge endpoint names the commit message `message`
        // (GitHub's `commit_message` field name is not read by Bitbucket).
        ...(target.commitMessage ? { message: target.commitMessage } : {}),
      },
    });
    return { done: true, replayed: false };
  } catch (error) {
    throw classifyBitbucketError(error);
  }
}
