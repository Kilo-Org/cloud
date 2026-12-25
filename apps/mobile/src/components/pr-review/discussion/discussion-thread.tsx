/* eslint-disable max-lines -- the thread card owns its shared-mutation consumer, reaction-hook scoping and memoized comment-row list together so pending-state scoping and row callbacks stay in one place. */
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
import {
  DiscussionMutationsProvider,
  useDiscussionMutations,
  useOptionalDiscussionMutations,
} from '@/components/pr-review/discussion/discussion-mutations';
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
import {
  useAddReactionMutation,
  useRemoveReactionMutation,
} from '@/lib/pr-review/discussion/use-review-discussion-mutations';
import { providerPrCapabilities, useProviderPrScope } from '@/lib/pr-review/provider-pr-ref';
import { useRelativeTimeNow } from '@/lib/hooks/use-now-ticker';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn, parseTimestamp, timeAgo } from '@/lib/utils';

// The separator's 14dp (`pt-4`) inset, measured to the next author row's circle.
const SEPARATED_COMMENT_PADDING = commentAuthorRowTopPadding(14);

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

export function DiscussionThread(props: Readonly<DiscussionThreadProps>) {
  // Standalone mounts keep their own mutation hooks via a local provider;
  // list mounts share the tab-level provider instead of mounting 3N observers.
  const sharedMutations = useOptionalDiscussionMutations();
  if (sharedMutations === null) {
    return (
      <DiscussionMutationsProvider>
        <DiscussionThreadContent {...props} />
      </DiscussionMutationsProvider>
    );
  }
  return <DiscussionThreadContent {...props} />;
}

type ThreadCommentListProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly thread: ReviewThread;
  readonly reactionsSupported: boolean;
  readonly readOnly: boolean;
  readonly viewerLogin: string | null;
  readonly onEditComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onDeleteComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onToggleReaction: (comment: ReviewComment, content: ReviewReactionContent) => void;
  readonly pendingAddReactionCommentNodeId: string | null;
  readonly pendingRemoveReactionCommentNodeId: string | null;
  readonly reactionPendingWithoutVariables: boolean;
};

type ReactionThreadCommentsProps = Omit<
  ThreadCommentListProps,
  | 'pendingAddReactionCommentNodeId'
  | 'pendingRemoveReactionCommentNodeId'
  | 'reactionPendingWithoutVariables'
  | 'onToggleReaction'
>;

const noopToggleReaction = (_comment: ReviewComment, _content: ReviewReactionContent) => {
  // Non-GitHub scopes render reactions read-only and never call this.
};

function DiscussionThreadContent({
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
  const { resolve, unresolve, reply } = useDiscussionMutations();
  const scope = useProviderPrScope({ owner, repo, number });
  const capabilities = providerPrCapabilities(scope.ref.platform);
  const isGithub = scope.ref.platform === 'github';
  const canReply = capabilities.canComment.supported;
  const canResolve = capabilities.canResolveThreads.supported;
  const canReact = isGithub && capabilities.reactions.supported;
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
  const resolvePending =
    resolve.isPending &&
    (resolve.variables?.threadId == null || resolve.variables.threadId === thread.threadId);
  const unresolvePending =
    unresolve.isPending &&
    (unresolve.variables?.threadId == null || unresolve.variables.threadId === thread.threadId);
  const resolveDisabled = resolvePending || unresolvePending;
  const resolveMutate = resolve.mutate;
  const unresolveMutate = unresolve.mutate;

  const onToggleResolve = useCallback(() => {
    selectionHaptic();
    if (thread.isResolved) {
      unresolveMutate({ threadId: thread.threadId });
    } else {
      resolveMutate({ threadId: thread.threadId });
    }
  }, [thread.isResolved, thread.threadId, resolveMutate, unresolveMutate]);

  const cardClassName = 'gap-3';
  const headerCommonProps = {
    anchorLabel,
    resolved: thread.isResolved,
    commentCount: thread.comments.length,
    firstTimestamp: firstComment?.createdAt ?? null,
    expanded,
    onToggleResolve,
    canResolve,
    resolveDisabled,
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
        {canReact ? (
          <ReactionThreadComments
            owner={owner}
            repo={repo}
            number={number}
            thread={thread}
            reactionsSupported={capabilities.reactions.supported}
            readOnly={false}
            viewerLogin={viewerLogin}
            onEditComment={onEditComment}
            onDeleteComment={onDeleteComment}
          />
        ) : (
          <ThreadCommentList
            owner={owner}
            repo={repo}
            number={number}
            thread={thread}
            reactionsSupported={capabilities.reactions.supported}
            readOnly={!isGithub}
            viewerLogin={viewerLogin}
            onEditComment={onEditComment}
            onDeleteComment={onDeleteComment}
            onToggleReaction={noopToggleReaction}
            pendingAddReactionCommentNodeId={null}
            pendingRemoveReactionCommentNodeId={null}
            reactionPendingWithoutVariables={false}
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

function ReactionThreadComments({
  owner,
  repo,
  number,
  thread,
  reactionsSupported,
  readOnly,
  viewerLogin,
  onEditComment,
  onDeleteComment,
}: Readonly<ReactionThreadCommentsProps>) {
  const addReaction = useAddReactionMutation(thread.threadId);
  const removeReaction = useRemoveReactionMutation(thread.threadId);
  const addReactionVariables = addReaction.isPending ? addReaction.variables : undefined;
  const removeReactionVariables = removeReaction.isPending ? removeReaction.variables : undefined;
  const pendingAddReactionCommentNodeId = addReactionVariables?.commentNodeId ?? null;
  const pendingRemoveReactionCommentNodeId = removeReactionVariables?.commentNodeId ?? null;
  const reactionPendingWithoutVariables =
    (addReaction.isPending && addReactionVariables === undefined) ||
    (removeReaction.isPending && removeReactionVariables === undefined);
  const addReactionMutate = addReaction.mutate;
  const removeReactionMutate = removeReaction.mutate;

  const onToggleReaction = useCallback(
    (comment: ReviewComment, content: ReviewReactionContent) => {
      // Haptic is emitted by ReactionsRow's press handler; don't double-fire here.
      const existing = comment.reactions.find(r => r.content === content);
      if (existing?.viewerHasReacted) {
        removeReactionMutate({ commentNodeId: comment.nodeId, content });
      } else {
        addReactionMutate({ commentNodeId: comment.nodeId, content });
      }
    },
    [addReactionMutate, removeReactionMutate]
  );

  return (
    <ThreadCommentList
      owner={owner}
      repo={repo}
      number={number}
      thread={thread}
      reactionsSupported={reactionsSupported}
      readOnly={readOnly}
      viewerLogin={viewerLogin}
      onEditComment={onEditComment}
      onDeleteComment={onDeleteComment}
      onToggleReaction={onToggleReaction}
      pendingAddReactionCommentNodeId={pendingAddReactionCommentNodeId}
      pendingRemoveReactionCommentNodeId={pendingRemoveReactionCommentNodeId}
      reactionPendingWithoutVariables={reactionPendingWithoutVariables}
    />
  );
}

function ThreadCommentList({
  owner,
  repo,
  number,
  thread,
  reactionsSupported,
  readOnly,
  viewerLogin,
  onEditComment,
  onDeleteComment,
  onToggleReaction,
  pendingAddReactionCommentNodeId,
  pendingRemoveReactionCommentNodeId,
  reactionPendingWithoutVariables,
}: Readonly<ThreadCommentListProps>) {
  return (
    <View className="gap-4">
      {thread.comments.map((comment, index) => (
        <ThreadCommentItem
          key={comment.nodeId}
          comment={comment}
          owner={owner}
          repo={repo}
          number={number}
          separated={index > 0}
          reactionsDisabled={
            reactionPendingWithoutVariables ||
            pendingAddReactionCommentNodeId === comment.nodeId ||
            pendingRemoveReactionCommentNodeId === comment.nodeId
          }
          readOnly={readOnly}
          reactionsSupported={reactionsSupported}
          viewerLogin={viewerLogin}
          onEditComment={onEditComment}
          onDeleteComment={onDeleteComment}
          onToggleReaction={onToggleReaction}
        />
      ))}
    </View>
  );
}

type ThreadCommentItemProps = {
  readonly comment: ReviewComment;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly separated: boolean;
  readonly reactionsDisabled: boolean;
  readonly readOnly: boolean;
  readonly reactionsSupported: boolean;
  readonly viewerLogin: string | null;
  readonly onEditComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onDeleteComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onToggleReaction: (comment: ReviewComment, content: ReviewReactionContent) => void;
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
  onEditComment,
  onDeleteComment,
  onToggleReaction,
}: Readonly<ThreadCommentItemProps>) {
  const handleToggleReaction = useCallback(
    (content: ReviewReactionContent) => {
      onToggleReaction(comment, content);
    },
    [onToggleReaction, comment]
  );
  const handleEditComment = useMemo(
    () =>
      onEditComment
        ? () => {
            onEditComment(comment, 'review');
          }
        : undefined,
    [onEditComment, comment]
  );
  const handleDeleteComment = useMemo(
    () =>
      onDeleteComment
        ? () => {
            onDeleteComment(comment, 'review');
          }
        : undefined,
    [onDeleteComment, comment]
  );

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
        onEditComment={handleEditComment}
        onDeleteComment={handleDeleteComment}
        onToggleReaction={handleToggleReaction}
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
