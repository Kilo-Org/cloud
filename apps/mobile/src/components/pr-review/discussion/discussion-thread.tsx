/* eslint-disable max-lines -- the card owns the anchor header, quoted diff, comment list rows and reply input together; extracting the row list would split the shared mutation and memo wiring */
// Single review-thread card: anchor header + optional quoted diff +
// comments list + reply input.
//
//   - COLLAPSED: the full card root is a pressable expand target
//     (a11y: "Discussion thread <anchor>", role button, collapsed
//     state). Tapping anywhere on the card expands the thread.
//   - EXPANDED: the root is a plain view. Only the header label row
//     is pressable (collapse). The resolve toggle is its own nested
//     pressable in both states.
//   - The thread header shows the anchor label ("src/a.ts L10 (Right side)"
//     or "File comment on src/a.ts" or "Outdated on ..."). The anchor
//     owns file-level and outdated metadata; the "Resolved" badge is
//     the sole Resolved text indicator. The resolve control is an
//     icon-only circular button (a11y: "Resolve thread" /
//     "Unresolve thread").
//   - Expanded LINE-anchored threads render a capped quoted diff
//     snippet (from thread.diffHunk) above the comments list. File-
//     level / empty / unparseable hunks show no snippet.
//   - Resolved threads are COLLAPSED by default (tapping the card
//     root expands them). The repo's UI/UX rule for compact product
//     rhythm is to keep the noise level down on the happy path, so an
//     accepted PR's collapsed thread pile shouldn't dominate the tab.
//   - The reply input is uncontrolled (iOS ref pattern) per the
//     repo's iOS rule and per the comment-composer reference
//     implementation. Submit calls the (non-optimistic) reply
//     mutation and re-fetches the list on settle.
//   - The resolve / unresolve / reaction toggles are OPTIMISTIC;
//     the mutation hooks own the cache update + rollback, so the
//     thread just routes the events and lets the cache flow.

import { selectionHaptic } from '@/lib/haptics';
import { CheckCheck, ChevronDown, ChevronUp } from '@/components/ui/icons';
import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { CommentRow } from '@/components/pr-review/discussion/comment-row';
import { Card } from '@/components/ui/card';
import { ResolveToggle } from '@/components/pr-review/discussion/discussion-thread-resolve-toggle';
import { ReplyInput } from '@/components/pr-review/discussion/reply-input';
import { ThreadDiffSnippet } from '@/components/pr-review/discussion/thread-diff-snippet';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import {
  type PrCommentKind,
  type ReviewComment,
  type ReviewReactionContent,
  type ReviewThread,
  selectThreadAnchorLabel,
} from '@/lib/pr-review/discussion/review-discussion-types';
import { commentAuthorRowTopPadding } from '@/lib/pr-review/comment-trailing-controls';
import { selectThreadDiffSnippet } from '@/lib/pr-review/discussion/thread-diff-snippet';
import { useDiscussionThreadMutations } from '@/components/pr-review/discussion/discussion-mutations';
import {
  useAddReactionMutation,
  useRemoveReactionMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';
import {
  githubPrRef,
  providerPrCapabilities,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import { useRelativeTimeNow } from '@/lib/hooks/use-now-ticker';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn, parseTimestamp, timeAgo } from '@/lib/utils';

// The separator's 14dp (`pt-4`) inset, measured to the next author row's circle.
const SEPARATED_COMMENT_PADDING = commentAuthorRowTopPadding(14);

const noopToggleReaction = () => {
  // Non-GitHub threads have no reaction write path; the row is read-only.
};

type DiscussionThreadProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly thread: ReviewThread;
  /** Controlled by the Discussion tab (keyed by threadId). */
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  /** The viewer's GitHub login, passed to comment rows for self-target gating. */
  readonly viewerLogin?: string | null;
  /** Invoked when the inline reply field gains focus (see useReplyFocusScroll). */
  readonly onReplyFocus?: () => void;
  /**
   * Own-comment actions (s4), bound per comment with `kind: 'review'` for
   * every row this card renders. Absent on a read-only provider scope, where
   * the rows keep today's affordances.
   */
  readonly onEditComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onDeleteComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
};

export function DiscussionThread({
  owner,
  repo,
  number,
  thread,
  expanded,
  onToggleExpand,
  viewerLogin = null,
  onReplyFocus,
  onEditComment,
  onDeleteComment,
}: Readonly<DiscussionThreadProps>) {
  // s6: the reply and resolve writes route through the `providerReview` seam
  // on a GitLab MR / Bitbucket PR (the mutation hooks pick the arm from the
  // provider scope the layout publishes), so what this card offers is decided
  // by the capability list, not by the platform. Reactions stay behind the
  // GitHub write path: the seam has no reaction procedure and no provider
  // read layer returns reaction data, so a provider comment row renders
  // read-only — the row shows nothing rather than a dead or failing
  // affordance.
  const scope = useProviderPrScope({ owner, repo, number });
  const capabilities = providerPrCapabilities(scope.ref.platform);
  const isGithub = scope.ref.platform === 'github';
  const canReply = capabilities.canComment.supported;
  const canResolve = capabilities.canResolveThreads.supported;
  const { resolveThread, unresolveThread, reply, isResolving } = useDiscussionThreadMutations(
    thread.threadId
  );
  const { t } = useTranslation();

  const anchorLabel = selectThreadAnchorLabel(thread);
  // Parse only when expanded; memoize so DiffLine's memo comparator sees a
  // stable `lines` identity across parent re-renders (e.g. reaction toggles).
  const { diffHunk, subjectType, path } = thread;
  const diffSnippet = useMemo(
    () => (expanded ? selectThreadDiffSnippet({ diffHunk, subjectType, path }) : null),
    [expanded, diffHunk, subjectType, path]
  );
  const firstComment = thread.comments[0];
  const onToggleResolve = useCallback(() => {
    selectionHaptic();
    if (thread.isResolved) {
      unresolveThread({ threadId: thread.threadId });
    } else {
      resolveThread({ threadId: thread.threadId });
    }
  }, [thread.isResolved, thread.threadId, resolveThread, unresolveThread]);

  const cardClassName = 'gap-3';
  const headerCommonProps = {
    anchorLabel,
    resolved: thread.isResolved,
    commentCount: thread.comments.length,
    firstTimestamp: firstComment?.createdAt ?? null,
    expanded,
    onToggleResolve,
    canResolve,
    resolveDisabled: isResolving,
    onToggleExpand,
  } as const;

  if (expanded) {
    // The provider reply target carries the provider-native ids the seam
    // needs: the thread's discussion/root-comment id and the first comment's
    // verbatim provider id (kept in `nodeId` by the read layer).
    const providerReply =
      !isGithub && firstComment
        ? {
            ref: scope.ref,
            threadId: thread.threadId,
            commentNodeId: firstComment.nodeId,
          }
        : undefined;
    return (
      <Card
        accessibilityLabel={t('prReview.discussion.threadAccessibilityLabel', { anchorLabel })}
        className={cardClassName}
      >
        <ThreadHeader {...headerCommonProps} />
        {diffSnippet ? <ThreadDiffSnippet snippet={diffSnippet} /> : null}
        {isGithub && capabilities.reactions.supported ? (
          <ReactionThreadComments
            threadId={thread.threadId}
            comments={thread.comments}
            owner={owner}
            repo={repo}
            number={number}
            viewerLogin={viewerLogin}
            readOnly={!isGithub}
            reactionsSupported={capabilities.reactions.supported}
            onEditComment={onEditComment}
            onDeleteComment={onDeleteComment}
          />
        ) : (
          <ThreadComments
            comments={thread.comments}
            owner={owner}
            repo={repo}
            number={number}
            viewerLogin={viewerLogin}
            readOnly={!isGithub}
            reactionsSupported={capabilities.reactions.supported}
            onEditComment={onEditComment}
            onDeleteComment={onDeleteComment}
            pendingReactionCommentNodeId={null}
            onToggleReaction={noopToggleReaction}
          />
        )}
        {firstComment && canReply ? (
          <ReplyInput
            owner={owner}
            repo={repo}
            number={number}
            commentId={firstComment.commentId}
            reply={reply}
            provider={providerReply}
            onInputFocus={onReplyFocus}
          />
        ) : null}
      </Card>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('prReview.discussion.threadAccessibilityLabel', { anchorLabel })}
      accessibilityState={{ expanded: false }}
      onPress={onToggleExpand}
      className="active:opacity-70"
    >
      <Card className={cardClassName}>
        <ThreadHeader {...headerCommonProps} />
      </Card>
    </Pressable>
  );
}

// ── Comments ──────────────────────────────────────────────────────────

type ThreadCommentsProps = {
  readonly comments: readonly ReviewComment[];
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly viewerLogin: string | null;
  readonly readOnly: boolean;
  readonly reactionsSupported: boolean;
  readonly pendingReactionCommentNodeId: string | null;
  readonly onToggleReaction: (comment: ReviewComment, content: ReviewReactionContent) => void;
  readonly onEditComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onDeleteComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
};

function ThreadComments({
  comments,
  pendingReactionCommentNodeId,
  onToggleReaction,
  ...rowProps
}: Readonly<ThreadCommentsProps>) {
  return (
    <View className="gap-4">
      {comments.map((comment, index) => (
        <ThreadCommentItem
          key={comment.nodeId}
          comment={comment}
          separated={index > 0}
          reactionsDisabled={pendingReactionCommentNodeId === comment.nodeId}
          onToggleReaction={onToggleReaction}
          {...rowProps}
        />
      ))}
    </View>
  );
}

// Only an expanded GitHub thread whose provider supports reactions mounts the
// reaction mutations: collapsed and non-reaction-capable threads never call
// useAddReactionMutation / useRemoveReactionMutation at all.
type ReactionThreadCommentsProps = Omit<
  ThreadCommentsProps,
  'pendingReactionCommentNodeId' | 'onToggleReaction'
> & {
  readonly threadId: string;
};

function ReactionThreadComments({
  threadId,
  ...commentProps
}: Readonly<ReactionThreadCommentsProps>) {
  const ref = githubPrRef(commentProps.owner, commentProps.repo, commentProps.number);
  const addReaction = useAddReactionMutation(threadId, ref);
  const removeReaction = useRemoveReactionMutation(threadId, ref);
  const addMutate = addReaction.mutate;
  const removeMutate = removeReaction.mutate;
  let pendingReactionCommentNodeId: string | null = null;
  if (addReaction.isPending) {
    pendingReactionCommentNodeId = addReaction.variables.commentNodeId;
  } else if (removeReaction.isPending) {
    pendingReactionCommentNodeId = removeReaction.variables.commentNodeId;
  }
  const onToggleReaction = useCallback(
    (comment: ReviewComment, content: ReviewReactionContent) => {
      // Haptic is emitted by ReactionsRow's press handler; don't double-fire here.
      const existing = comment.reactions.find(r => r.content === content);
      if (existing?.viewerHasReacted) {
        removeMutate({ commentNodeId: comment.nodeId, content });
      } else {
        addMutate({ commentNodeId: comment.nodeId, content });
      }
    },
    [addMutate, removeMutate]
  );
  return (
    <ThreadComments
      {...commentProps}
      pendingReactionCommentNodeId={pendingReactionCommentNodeId}
      onToggleReaction={onToggleReaction}
    />
  );
}

type ThreadCommentItemProps = Omit<
  ThreadCommentsProps,
  'comments' | 'pendingReactionCommentNodeId'
> & {
  readonly comment: ReviewComment;
  readonly separated: boolean;
  readonly reactionsDisabled: boolean;
};

const ThreadCommentItem = memo(function ThreadCommentItem({
  comment,
  owner,
  repo,
  number,
  separated,
  reactionsDisabled,
  readOnly,
  reactionsSupported,
  viewerLogin,
  onToggleReaction,
  onEditComment,
  onDeleteComment,
}: Readonly<ThreadCommentItemProps>) {
  const toggleReaction = useCallback(
    (content: ReviewReactionContent) => {
      onToggleReaction(comment, content);
    },
    [comment, onToggleReaction]
  );
  const editComment = useCallback(() => {
    onEditComment?.(comment, 'review');
  }, [comment, onEditComment]);
  const deleteComment = useCallback(() => {
    onDeleteComment?.(comment, 'review');
  }, [comment, onDeleteComment]);
  return (
    <View
      style={separated ? SEPARATED_COMMENT_PADDING : undefined}
      className={cn(separated && 'border-t-[0.5px] border-hair-soft')}
    >
      <CommentRow
        comment={comment}
        owner={owner}
        repo={repo}
        number={number}
        commentKind="review"
        reactionsDisabled={reactionsDisabled}
        readOnly={readOnly}
        reactionsSupported={reactionsSupported}
        viewerLogin={viewerLogin}
        onEditComment={onEditComment ? editComment : undefined}
        onDeleteComment={onDeleteComment ? deleteComment : undefined}
        onToggleReaction={toggleReaction}
      />
    </View>
  );
});

// ── Header ────────────────────────────────────────────────────────────

type ThreadHeaderProps = {
  readonly anchorLabel: string;
  readonly resolved: boolean;
  readonly commentCount: number;
  readonly firstTimestamp: string | null;
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly onToggleResolve: () => void;
  /** False on a GitLab/Bitbucket scope: the resolve control is withheld. */
  readonly canResolve: boolean;
  readonly resolveDisabled: boolean;
};

function ThreadHeader({
  anchorLabel,
  resolved,
  commentCount,
  firstTimestamp,
  expanded,
  onToggleExpand,
  onToggleResolve,
  canResolve,
  resolveDisabled,
}: Readonly<ThreadHeaderProps>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const now = useRelativeTimeNow();
  const relative = firstTimestamp ? timeAgo(parseTimestamp(firstTimestamp), undefined, now) : null;
  const LabelRow = (expanded ? Pressable : View) as typeof View;
  const labelRowA11y = expanded
    ? ({
        accessibilityRole: 'button',
        accessibilityLabel: t('prReview.discussion.collapseThread'),
        onPress: onToggleExpand,
      } as const)
    : ({} as const);
  return (
    <View className="gap-2">
      {/* `items-center`: the resolve control's tap frame is taller than the
          anchor label, and the row holds that frame so the whole target is
          hittable (a negative margin would push part of it outside the row,
          where React Native stops delivering touches). Centering keeps the
          label aligned with the control's visible circle. */}
      <View className="flex-row items-center justify-between gap-2">
        <LabelRow
          {...labelRowA11y}
          className={cn('flex-1 flex-row items-center gap-2', expanded && 'active:opacity-70')}
        >
          {expanded ? (
            <ChevronUp size={16} color={colors.mutedForeground} />
          ) : (
            <ChevronDown size={16} color={colors.mutedForeground} />
          )}
          <Text className="flex-1 font-mono-medium text-sm text-foreground" numberOfLines={1}>
            {anchorLabel}
          </Text>
        </LabelRow>
        {canResolve ? (
          <ResolveToggle resolved={resolved} disabled={resolveDisabled} onPress={onToggleResolve} />
        ) : null}
      </View>
      <View className="flex-row flex-wrap items-center gap-1.5">
        {resolved ? (
          // A resolved mark sits on the thread's card, so it takes a tint of
          // its own instead of the card's secondary fill (which the card now
          // paints) — the tile pair is the palette's tinted-surface token.
          <View className="flex-row items-center gap-1 rounded-full bg-good-tile-bg px-2 py-0.5">
            <CheckCheck size={10} color={colors.good} />
            <Text className="text-xs font-medium text-good">
              {t('prReview.discussion.resolved')}
            </Text>
          </View>
        ) : null}
        <Text variant="muted" className="text-xs">
          {t('prReview.discussion.comment', {
            count: commentCount,
            displayCount: formatNumber(commentCount, i18n.language),
          })}
          {relative ? t('prReview.discussion.startedRelative', { relative }) : ''}
        </Text>
      </View>
    </View>
  );
}
