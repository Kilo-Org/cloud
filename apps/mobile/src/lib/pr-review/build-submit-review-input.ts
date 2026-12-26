import { type ReviewEvent, type ReviewSide } from '@kilocode/app-shared/pr-review';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { i18n } from '@/i18n';

export type { ReviewEvent } from '@kilocode/app-shared/pr-review';

type RouterInputs = inferRouterInputs<MobileRouter>;
export type SubmitReviewInput = RouterInputs['githubPrReview']['submitReview'];
export type SubmitReviewComment = NonNullable<SubmitReviewInput['comments']>[number];

/**
 * GitHub rejects REQUEST_CHANGES and COMMENT reviews that carry neither a
 * summary nor at least one comment; APPROVE has no such requirement. Mirrored
 * client-side so the sheet can explain the requirement instead of round-
 * tripping to a 422.
 */
export function reviewSubmitBlockReason(args: {
  event: ReviewEvent;
  hasSummary: boolean;
  commentCount: number;
}): string | null {
  if (args.event === 'APPROVE') {
    return null;
  }
  if (args.hasSummary || args.commentCount > 0) {
    return null;
  }
  if (args.event === 'REQUEST_CHANGES') {
    return i18n.t('prReview.submit.blockedRequestChanges');
  }
  return i18n.t('prReview.submit.blockedComment');
}

type BuildSubmitReviewInputArgs = {
  owner: string;
  repo: string;
  number: number;
  event: ReviewEvent;
  body?: string;
  commitSha: string;
  items: readonly {
    path: string;
    line: number;
    side: ReviewSide;
    startLine?: number;
    body: string;
  }[];
};

/**
 * Pure mapper from the pending-review queue + review event to the
 * `submitReview` tRPC input. The caller passes only the fresh items (those
 * whose `commitSha` matches the current head); stale items are never sent.
 *
 * Per the S3 contract, `startLine` and `startSide` must be supplied together
 * or omitted together.
 */
export function buildSubmitReviewInput(args: BuildSubmitReviewInputArgs): SubmitReviewInput {
  const comments: SubmitReviewComment[] = args.items.map(item => ({
    path: item.path,
    line: item.line,
    side: item.side,
    ...(item.startLine !== undefined ? { startLine: item.startLine, startSide: item.side } : {}),
    body: item.body,
  }));

  const trimmedBody = args.body?.trim() ?? '';
  return {
    owner: args.owner,
    repo: args.repo,
    number: args.number,
    event: args.event,
    ...(trimmedBody.length > 0 ? { body: trimmedBody } : {}),
    commitSha: args.commitSha,
    ...(comments.length > 0 ? { comments } : {}),
  };
}

/**
 * The real diff position a provider comment anchors to (c3): the line the
 * user tapped, with `startLine` marking the first line of a multi-line
 * range ending at `line`. Absent, the comment is a top-level note.
 */
export type ProviderCommentAnchor = {
  path: string;
  side: ReviewSide;
  line: number;
  startLine?: number;
};

/** One anchored item in a provider `submitReview` batch (c3). */
export type ProviderSubmitReviewComment = ProviderCommentAnchor & { body: string };

/**
 * The no-anchor fallback body: when the composer has no real diff position,
 * the location rides in the text itself, in the same `path:L10–L20` format
 * the pending list shows.
 */
export function formatPendingCommentBody(item: {
  path: string;
  line: number;
  startLine?: number;
  body: string;
}): string {
  const location =
    item.startLine !== undefined && item.startLine !== item.line
      ? `${item.path}:L${item.startLine}–L${item.line}`
      : `${item.path}:L${item.line}`;
  return `${location}\n\n${item.body}`;
}

/**
 * The provider `submitReview` intent the submit sheet builds: every pending
 * item with a side rides the real `comments` batch; an item without one
 * keeps the text-anchored body (the no-anchor fallback). Empty body parts
 * are dropped, so an approve with a summary alone posts exactly the summary
 * and an approve with neither posts nothing. Comment items keep the router's
 * field order (path, side, line, startLine, body): the server hashes the
 * parsed batch into the `submit_review` fingerprint, and a key drift rotates
 * the dedupe identity.
 */
export function buildProviderSubmitInput(
  summary: string,
  items: readonly {
    path: string;
    side?: ReviewSide;
    line: number;
    startLine?: number;
    body: string;
  }[]
) {
  const comments: ProviderSubmitReviewComment[] = [];
  const folded: string[] = [];
  for (const item of items) {
    if (item.side === undefined) {
      folded.push(formatPendingCommentBody(item));
    } else {
      const { path, side, line, startLine, body } = item;
      comments.push({ path, side, line, ...(startLine !== undefined ? { startLine } : {}), body });
    }
  }
  const body = [summary.trim(), ...folded].filter(part => part.length > 0).join('\n\n');
  return { body, comments };
}
