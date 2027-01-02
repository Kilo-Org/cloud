// Memoized row components for the Discussion FlashList. Each row receives only
// its own expansion boolean and stable callbacks, so toggling one thread leaves
// every unchanged conversation and thread row with identical props.

import { memo, useCallback } from 'react';
import { View } from 'react-native';

import { CommentRow } from '@/components/pr-review/discussion/comment-row';
import { DiscussionThread } from '@/components/pr-review/discussion/discussion-thread';
import { Card } from '@/components/ui/card';
import { commentAuthorRowTopPadding } from '@/lib/pr-review/comment-trailing-controls';
import {
  type PrCommentKind,
  type ReviewComment,
  type ReviewThread,
} from '@/lib/pr-review/discussion/review-discussion-types';

const noopReactionToggle = () => {
  // Conversation comments are read-only (A2.3): no reaction mutations.
};

// The card's `p-3.5` (12.25dp) top inset, measured to the author row's circle.
const CARD_TOP_PADDING = commentAuthorRowTopPadding(12.25);

type ConversationRowItemProps = {
  readonly comment: ReviewComment;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly reactionsSupported: boolean;
  readonly viewerLogin: string | null;
  readonly onEditComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onDeleteComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
};

export const ConversationRowItem = memo(function ConversationRowItem({
  comment,
  owner,
  repo,
  number,
  reactionsSupported,
  viewerLogin,
  onEditComment,
  onDeleteComment,
}: Readonly<ConversationRowItemProps>) {
  const handleEditComment = useCallback(() => {
    onEditComment?.(comment, 'conversation');
  }, [comment, onEditComment]);
  const handleDeleteComment = useCallback(() => {
    onDeleteComment?.(comment, 'conversation');
  }, [comment, onDeleteComment]);

  return (
    <View className="px-4 pb-3">
      <Card style={CARD_TOP_PADDING} className="gap-2.5">
        <CommentRow
          comment={comment}
          owner={owner}
          repo={repo}
          number={number}
          commentKind="conversation"
          readOnly
          // s6: reactions render only when the provider exposes them;
          // a provider without them shows no reaction row at all.
          reactionsSupported={reactionsSupported}
          viewerLogin={viewerLogin}
          onEditComment={onEditComment ? handleEditComment : undefined}
          onDeleteComment={onDeleteComment ? handleDeleteComment : undefined}
          onToggleReaction={noopReactionToggle}
        />
      </Card>
    </View>
  );
});

type ThreadRowItemProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly thread: ReviewThread;
  readonly index: number;
  readonly expanded: boolean;
  readonly viewerLogin: string | null;
  readonly onToggleExpand: (thread: ReviewThread, index: number) => void;
  readonly onReplyInputFocus?: (index: number) => void;
  readonly onEditComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
  readonly onDeleteComment?: (comment: ReviewComment, kind: PrCommentKind) => void;
};

export const ThreadRowItem = memo(function ThreadRowItem({
  owner,
  repo,
  number,
  thread,
  index,
  expanded,
  viewerLogin,
  onToggleExpand,
  onReplyInputFocus,
  onEditComment,
  onDeleteComment,
}: Readonly<ThreadRowItemProps>) {
  const handleToggleExpand = useCallback(() => {
    onToggleExpand(thread, index);
  }, [onToggleExpand, thread, index]);
  const handleReplyFocus = useCallback(() => {
    onReplyInputFocus?.(index);
  }, [onReplyInputFocus, index]);

  return (
    <View className="px-4 pb-3">
      <DiscussionThread
        owner={owner}
        repo={repo}
        number={number}
        thread={thread}
        viewerLogin={viewerLogin}
        expanded={expanded}
        onToggleExpand={handleToggleExpand}
        onReplyFocus={handleReplyFocus}
        onEditComment={onEditComment}
        onDeleteComment={onDeleteComment}
      />
    </View>
  );
});
