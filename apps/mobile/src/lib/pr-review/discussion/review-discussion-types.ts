/* eslint-disable max-lines -- the pure DTO types, anchor/label selectors, and the discussion cache reducers share one Node-testable module */
// Pure types, helpers, and reducers for the PR review Discussion tab.
//
// The discussion tab is built from three pure contracts:
//   1. The trpc DTO shapes (thread / comment / reaction) — these
//      mirror the committed S2 read DTO and S3 mutation DTOs.
//   2. `selectThreadAnchorLabel` — turns a thread's nullable anchor
//      (file-level vs line-anchored vs outdated) into the label shown
//      in the thread header. Pure, no React.
//   3. `applyResolveToggle` / `applyReactionToggle` / `applyReactionState`
//      — pure cache reducers that flip a single thread / comment in the
//      `InfiniteData<{threads, nextCursor}>` cache used by the
//      `listReviewThreads` infinite query. Used by the optimistic
//      `onMutate` of the resolve / unresolve / reaction mutations, the
//      rollback in `onError`, and the success-time recovery that
//      re-asserts an idempotent result over a concurrent refetch.
//
// Keeping these pure (no React, no trpc, no expo) means they can be
// unit-tested in plain Node and reused by the diff viewer if it later
// wants to compute its own indicators from the same cache.

import {
  type CommentKind,
  REACTION_CONTENTS,
  type ReactionContent,
  type ReviewSide,
} from '@kilocode/app-shared/pr-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { parseTimestamp } from '@/lib/utils';

// GitHub's 8 review-comment reaction content values. The trpc DTO
// exposes this as a plain `string`; we narrow to the union here so
// the reducer and the pill row get exhaustiveness checking.
export type ReviewReactionContent = ReactionContent;

export const REVIEW_REACTION_CONTENTS: readonly ReviewReactionContent[] = REACTION_CONTENTS;

// Derive the wire (DTO) shapes from the tRPC `listReviewThreads` output so a
// backend contract change (fields, nullability) is type-checked here rather
// than silently drifting from a hand-copied shape (apps/mobile/AGENTS.md).
type RouterOutputs = inferRouterOutputs<MobileRouter>;
type ReviewThreadsPage = RouterOutputs['githubPrReview']['listReviewThreads'];
export type ReviewThread = ReviewThreadsPage['threads'][number];
export type ReviewComment = ReviewThread['comments'][number];
/** Conversation (issue) comments share the review-comment DTO shape. */
export type ConversationComment = ReviewThreadsPage['conversation'][number];

export type ReviewThreadsInfiniteData = {
  readonly pages: readonly ReviewThreadsPage[];
  readonly pageParams: readonly unknown[];
};

/**
 * One row in the Discussion tab's merged chronological list.
 * Threads stay intact as single items (nested comments do not get
 * independent outer-list positions). Conversation comments are
 * individual rows.
 */
export type DiscussionListItem =
  | { readonly kind: 'thread'; readonly thread: ReviewThread }
  | { readonly kind: 'comment'; readonly comment: ConversationComment };

/**
 * Display label for a thread's anchor. Every displayed word comes from the
 * `prReview.discussion.anchor.*` catalog keys, composed inside the
 * translated string: the diff-side label (`sideLeft` / `sideRight`) is the
 * `{{side}}` interpolation value of a side-bearing sentence key, and the
 * `L` markers live in the `line` / `lineRange` patterns — never
 * concatenated in code. Each branch renders through exactly ONE sentence
 * `i18n.t` call (its word fragments are computed first, passed as values).
 * The label reflects THREE different nullable shapes:
 *   - file-level (`subjectType==='FILE'` or `line===null`):
 *     `fileCommentOnPath` / `fileComment`
 *   - outdated (`isOutdated` true): `outdatedOnPath` / `outdatedOnPathSide` /
 *     `outdatedSide` (no original line) / `outdatedOnPathLinesSide` /
 *     `outdatedOnLinesSide`, with the original
 *     single line (`line` pattern) or range (`lineRange` pattern) as
 *     `{{lines}}`; a side-less thread (`diffSide` null) renders through the
 *     existing side-less sentence keys (`outdatedOnPathLines` /
 *     `outdatedOnLines`)
 *   - active line: `lineOnPathLineSide` / `lineOnlyLineSide`; active range:
 *     `lineOnPathRangeSide` / `lineOnlyRangeSide`, with the range rendered
 *     through `lineRange`; a side-less thread composes the data `path` with
 *     the translated `line` / `lineRange` pattern (no side-bearing slot).
 */
export function selectThreadAnchorLabel(thread: ReviewThread): string {
  const path = thread.path ?? '';
  // Outdated threads anchor via `original*` (their current-line `line`
  // field is null because the diff has moved past the comment).
  if (thread.isOutdated) {
    const { originalLine, originalStartLine } = thread;
    // No complete original anchor — fall back to a path-only outdated label
    // (never render a dangling placeholder). The side keeps its slot here:
    // base appended the raw token to these two labels too.
    if (originalLine === null) {
      if (thread.diffSide === null) {
        return path
          ? i18n.t('prReview.discussion.anchor.outdatedOnPath', { path })
          : i18n.t('prReview.discussion.outdated');
      }
      const side = sideLabel(thread.diffSide);
      return path
        ? i18n.t('prReview.discussion.anchor.outdatedOnPathSide', { path, side })
        : i18n.t('prReview.discussion.anchor.outdatedSide', { side });
    }
    const lines =
      originalStartLine !== null && originalStartLine !== originalLine
        ? i18n.t('prReview.discussion.anchor.lineRange', {
            startLine: originalStartLine,
            endLine: originalLine,
          })
        : i18n.t('prReview.discussion.anchor.line', { line: originalLine });
    if (thread.diffSide === null) {
      return path
        ? i18n.t('prReview.discussion.anchor.outdatedOnPathLines', { path, lines })
        : i18n.t('prReview.discussion.anchor.outdatedOnLines', { lines });
    }
    const side = sideLabel(thread.diffSide);
    return path
      ? i18n.t('prReview.discussion.anchor.outdatedOnPathLinesSide', { path, lines, side })
      : i18n.t('prReview.discussion.anchor.outdatedOnLinesSide', { lines, side });
  }
  // File-level (subjectType FILE or no line) — only show path.
  if (thread.subjectType === 'FILE' || thread.line === null) {
    return path
      ? i18n.t('prReview.discussion.anchor.fileCommentOnPath', { path })
      : i18n.t('prReview.discussion.anchor.fileComment');
  }
  // Active line / range: the `L` marker comes from the `line` / `lineRange`
  // pattern, the side label from `sideLeft` / `sideRight` — both inside the
  // translated sentence keys. The sentence keys carry the `L` themselves, so
  // the side-bearing calls pass the RAW line number (word fragments only feed
  // the side-less compositions and the `{{lineRange}}` range slot).
  if (thread.startLine !== null && thread.startLine !== thread.line) {
    const lineRange = i18n.t('prReview.discussion.anchor.lineRange', {
      startLine: thread.startLine,
      endLine: thread.line,
    });
    if (thread.diffSide === null) {
      return path ? `${path} ${lineRange}` : lineRange;
    }
    const side = sideLabel(thread.diffSide);
    return path
      ? i18n.t('prReview.discussion.anchor.lineOnPathRangeSide', { path, lineRange, side })
      : i18n.t('prReview.discussion.anchor.lineOnlyRangeSide', { lineRange, side });
  }
  if (thread.diffSide === null) {
    const line = i18n.t('prReview.discussion.anchor.line', { line: thread.line });
    return path ? `${path} ${line}` : line;
  }
  const side = sideLabel(thread.diffSide);
  return path
    ? i18n.t('prReview.discussion.anchor.lineOnPathLineSide', { path, line: thread.line, side })
    : i18n.t('prReview.discussion.anchor.lineOnlyLineSide', { line: thread.line, side });
}

/** `sideLeft` / `sideRight` label for a non-null thread diff side. */
function sideLabel(diffSide: ReviewSide): string {
  return i18n.t(
    diffSide === 'LEFT'
      ? 'prReview.discussion.anchor.sideLeft'
      : 'prReview.discussion.anchor.sideRight'
  );
}

/**
 * Display name for a comment author. Returns "deleted user" when the
 * author is null (deleted / banned GitHub accounts surface as
 * `author: null` in the GraphQL DTO).
 */
export function selectCommentAuthorName(author: ReviewComment['author']): string {
  return author?.login ?? i18n.t('prReview.discussion.deletedUser');
}

/**
 * Sort key timestamp for a discussion list item.
 * - Thread: first comment's `createdAt` (later replies stay nested).
 * - Conversation comment: its own `createdAt`.
 * Returns `null` when missing or unparseable so those items sort after
 * every item with a usable timestamp (A2.2 total-order rule).
 */
export function discussionItemTimestampMs(item: DiscussionListItem): number | null {
  const raw =
    item.kind === 'thread' ? (item.thread.comments[0]?.createdAt ?? null) : item.comment.createdAt;
  if (raw == null || raw === '') {
    return null;
  }
  const ms = parseTimestamp(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function discussionItemIdentity(item: DiscussionListItem): string {
  return item.kind === 'thread' ? item.thread.threadId : item.comment.nodeId;
}

/**
 * Kind/identity tie-break for the A2.2 total order, used once timestamps are
 * known to tie (including when both items lack a usable timestamp).
 */
export function compareDiscussionListItemsTieBreak(
  a: DiscussionListItem,
  b: DiscussionListItem
): number {
  const aKind = a.kind === 'thread' ? 0 : 1;
  const bKind = b.kind === 'thread' ? 0 : 1;
  if (aKind !== bKind) {
    return aKind - bKind;
  }
  const aId = discussionItemIdentity(a);
  const bId = discussionItemIdentity(b);
  if (aId < bId) {
    return -1;
  }
  if (aId > bId) {
    return 1;
  }
  return 0;
}

/**
 * A2.2 total order over every DTO-legal input:
 *   1. `createdAt` ascending (usable timestamps before missing/unparseable)
 *   2. threads before conversation comments on a tie
 *   3. stable string identity (`threadId` / `nodeId`) lexicographic
 */
export function compareDiscussionListItems(a: DiscussionListItem, b: DiscussionListItem): number {
  const aMs = discussionItemTimestampMs(a);
  const bMs = discussionItemTimestampMs(b);
  const aHas = aMs !== null;
  const bHas = bMs !== null;
  if (aHas && bHas && aMs !== bMs) {
    return aMs - bMs;
  }
  if (aHas !== bHas) {
    return aHas ? -1 : 1;
  }
  return compareDiscussionListItemsTieBreak(a, b);
}

/**
 * Merge review threads and conversation comments into one ascending list.
 *
 * Full re-sort of the **entire loaded set** on every call (R4 / plan
 * ordering rule): never rely on page arrival order (GitHub's
 * `reviewThreads` connection has no ordering guarantee), and never sort
 * only the newest page. A later "Load more" page can therefore insert
 * rows mid-list; that is accepted.
 *
 * Conversation comments are complete after page one; callers should pass
 * the first page's `conversation` (later pages are `[]` by contract).
 */
export function mergeDiscussionListItems(
  threads: readonly ReviewThread[],
  conversation: readonly ConversationComment[]
): readonly DiscussionListItem[] {
  const items: DiscussionListItem[] = [
    ...threads.map(thread => ({ kind: 'thread' as const, thread })),
    ...conversation.map(comment => ({ kind: 'comment' as const, comment })),
  ];
  items.sort(compareDiscussionListItems);
  return items;
}

/** Empty only when neither threads nor conversation comments are present. */
export function isDiscussionEmpty(
  threads: readonly ReviewThread[],
  conversation: readonly ConversationComment[]
): boolean {
  return threads.length === 0 && conversation.length === 0;
}

/**
 * Toggle a single thread's `isResolved` flag in the cached
 * `InfiniteData<ReviewThreadsPage>`. The reducer walks every page
 * and flips the matching threadId. Returns a new object so the
 * cache update is detected by react-query. Returns the same
 * reference when no thread matched or when the value is already
 * at the target state.
 */
export function applyResolveToggle(
  data: ReviewThreadsInfiniteData | undefined,
  threadId: string,
  nextIsResolved: boolean
): ReviewThreadsInfiniteData | undefined {
  if (!data) {
    return data;
  }
  const nextPages = data.pages.map(page => {
    const nextThreads = page.threads.map(thread =>
      thread.threadId === threadId && thread.isResolved !== nextIsResolved
        ? { ...thread, isResolved: nextIsResolved }
        : thread
    );
    const pageChanged = nextThreads.some((thread, index) => thread !== page.threads[index]);
    return pageChanged ? { ...page, threads: nextThreads } : page;
  });
  const changed = nextPages.some((page, index) => page !== data.pages[index]);
  return changed ? { ...data, pages: nextPages } : data;
}

/** Walk cached pages to the matching thread comment and rewrite its reactions. */
function updateCommentReaction(args: {
  data: ReviewThreadsInfiniteData | undefined;
  threadId: string;
  commentNodeId: string;
  content: string;
  update: (comment: ReviewComment) => ReviewComment['reactions'] | null;
}): ReviewThreadsInfiniteData | undefined {
  const { data, threadId, commentNodeId, update } = args;
  if (!data) {
    return data;
  }
  const nextPages = data.pages.map(page => {
    const nextThreads = page.threads.map(thread => {
      if (thread.threadId !== threadId) {
        return thread;
      }
      const nextComments = thread.comments.map(comment => {
        if (comment.nodeId !== commentNodeId) {
          return comment;
        }
        const reactions = update(comment);
        return reactions === null ? comment : { ...comment, reactions };
      });
      const commentsChanged = nextComments.some(
        (comment, index) => comment !== thread.comments[index]
      );
      return commentsChanged ? { ...thread, comments: nextComments } : thread;
    });
    const pageChanged = nextThreads.some((thread, index) => thread !== page.threads[index]);
    return pageChanged ? { ...page, threads: nextThreads } : page;
  });
  const changed = nextPages.some((page, index) => page !== data.pages[index]);
  if (!changed) {
    return data;
  }
  return { ...data, pages: nextPages };
}

/**
 * Toggle a single reaction in a single comment. When the viewer is
 * already reacted, the reaction is removed (count -1, viewerHasReacted
 * false). When the viewer is not yet reacted, it is added (count +1,
 * viewerHasReacted true). If the reaction's content is not in the
 * known set (unknown future GitHub value), it is treated as an
 * upsert by the existing-bucket path. If the bucket is not present
 * yet, it is appended. Returns a new InfiniteData so react-query
 * sees the change.
 */
export function applyReactionToggle(args: {
  data: ReviewThreadsInfiniteData | undefined;
  threadId: string;
  commentNodeId: string;
  content: string;
}): ReviewThreadsInfiniteData | undefined {
  const { content } = args;
  return updateCommentReaction({
    ...args,
    update: comment => {
      const existing = comment.reactions.find(r => r.content === content);
      if (existing) {
        if (existing.viewerHasReacted) {
          // Remove: count -1, clear viewer flag. Guard against
          // underflow if the server count was already 0.
          return comment.reactions.map(r =>
            r.content === content
              ? {
                  ...r,
                  count: Math.max(0, r.count - 1),
                  viewerHasReacted: false,
                }
              : r
          );
        }
        return comment.reactions.map(r =>
          r.content === content ? { ...r, count: r.count + 1, viewerHasReacted: true } : r
        );
      }
      return [...comment.reactions, { content, count: 1, viewerHasReacted: true }];
    },
  });
}

/**
 * Set one reaction's viewer state to an explicit target, both adding and
 * removing. Unlike {@link applyReactionToggle}, applying this twice is a
 * no-op on the second call, so a successful mutation can re-assert its result
 * after a concurrent page-one refetch overwrote the optimistic cache.
 */
export function applyReactionState(args: {
  data: ReviewThreadsInfiniteData | undefined;
  threadId: string;
  commentNodeId: string;
  content: string;
  viewerHasReacted: boolean;
}): ReviewThreadsInfiniteData | undefined {
  const { content, viewerHasReacted } = args;
  return updateCommentReaction({
    ...args,
    update: comment => {
      const existing = comment.reactions.find(r => r.content === content);
      if (!existing) {
        return viewerHasReacted
          ? [...comment.reactions, { content, count: 1, viewerHasReacted: true }]
          : null;
      }
      if (existing.viewerHasReacted === viewerHasReacted) {
        return null;
      }
      return comment.reactions.map(r =>
        r.content === content
          ? {
              ...r,
              count: viewerHasReacted ? r.count + 1 : Math.max(0, r.count - 1),
              viewerHasReacted,
            }
          : r
      );
    },
  });
}

/**
 * The two posted-comment kinds the CRUD reducers address. A review comment
 * lives nested inside `page.threads[].comments`; a conversation (issue)
 * comment lives in `page.conversation`.
 */
export type PrCommentKind = CommentKind;

/** Identify exactly one posted comment in the cached pages. */
export type PrCommentTarget = {
  readonly kind: PrCommentKind;
  readonly commentId: number;
};

/**
 * Replace one posted comment's `bodyMarkdown` in the cached
 * `InfiniteData<ReviewThreadsPage>`. `kind === 'review'` walks every
 * `page.threads[].comments`; `kind === 'conversation'` walks
 * `page.conversation`. An unmatched `commentId` (or a body that already
 * matches) returns the input reference unchanged — never a crash and never a
 * blanked comment. Returns a new object so react-query sees the optimistic
 * edit.
 */
export function applyCommentBodyUpdate(
  data: ReviewThreadsInfiniteData | undefined,
  args: PrCommentTarget & { readonly body: string }
): ReviewThreadsInfiniteData | undefined {
  const { kind, commentId, body } = args;
  if (!data) {
    return data;
  }
  const nextPages = data.pages.map(page => {
    if (kind === 'conversation') {
      const nextConversation = page.conversation.map(comment =>
        comment.commentId === commentId && comment.bodyMarkdown !== body
          ? { ...comment, bodyMarkdown: body }
          : comment
      );
      const conversationChanged = nextConversation.some(
        (comment, index) => comment !== page.conversation[index]
      );
      return conversationChanged ? { ...page, conversation: nextConversation } : page;
    }
    const nextThreads = page.threads.map(thread => {
      const nextComments = thread.comments.map(comment =>
        comment.commentId === commentId && comment.bodyMarkdown !== body
          ? { ...comment, bodyMarkdown: body }
          : comment
      );
      const commentsChanged = nextComments.some(
        (comment, index) => comment !== thread.comments[index]
      );
      return commentsChanged ? { ...thread, comments: nextComments } : thread;
    });
    const threadsChanged = nextThreads.some((thread, index) => thread !== page.threads[index]);
    return threadsChanged ? { ...page, threads: nextThreads } : page;
  });
  const changed = nextPages.some((page, index) => page !== data.pages[index]);
  return changed ? { ...data, pages: nextPages } : data;
}

/**
 * Remove one posted comment from the cached `InfiniteData<ReviewThreadsPage>`.
 * `kind === 'conversation'` drops the row from `page.conversation`.
 * `kind === 'review'` drops the comment from its thread, and when the comment
 * is the thread's ROOT (first) comment the whole thread is dropped, because
 * GitHub deletes a review thread with its root comment. An unmatched id
 * returns the input reference unchanged. `nextCursor` and every untouched
 * page are preserved by reference.
 */
export function applyCommentRemoval(
  data: ReviewThreadsInfiniteData | undefined,
  args: PrCommentTarget
): ReviewThreadsInfiniteData | undefined {
  const { kind, commentId } = args;
  if (!data) {
    return data;
  }
  const nextPages = data.pages.map(page => {
    if (kind === 'conversation') {
      const nextConversation = page.conversation.filter(comment => comment.commentId !== commentId);
      return nextConversation.length === page.conversation.length
        ? page
        : { ...page, conversation: nextConversation };
    }
    const nextThreads = page.threads.flatMap(thread => {
      const index = thread.comments.findIndex(comment => comment.commentId === commentId);
      if (index === -1) {
        return [thread];
      }
      if (index === 0) {
        return [];
      }
      return [
        {
          ...thread,
          comments: thread.comments.filter(comment => comment.commentId !== commentId),
        },
      ];
    });
    // Compare by length as well as by index: dropping the last thread (or the
    // only one) shifts nothing at the indices that remain, so an index-only
    // check would report the page unchanged and the removal would silently
    // no-op until the settle refetch reconciled it.
    const threadsChanged =
      nextThreads.length !== page.threads.length ||
      nextThreads.some((thread, index) => thread !== page.threads[index]);
    return threadsChanged ? { ...page, threads: nextThreads } : page;
  });
  const changed = nextPages.some((page, index) => page !== data.pages[index]);
  return changed ? { ...data, pages: nextPages } : data;
}

/**
 * Locate the thread + comment in the cached data. Returns `null` when
 * either is missing so the optimistic reducer can early-out.
 */
export function findReviewComment(
  data: ReviewThreadsInfiniteData | undefined,
  threadId: string,
  commentNodeId: string
): ReviewComment | null {
  if (!data) {
    return null;
  }
  for (const page of data.pages) {
    for (const thread of page.threads) {
      if (thread.threadId === threadId) {
        const match = thread.comments.find(comment => comment.nodeId === commentNodeId);
        if (match) {
          return match;
        }
      }
    }
  }
  return null;
}
