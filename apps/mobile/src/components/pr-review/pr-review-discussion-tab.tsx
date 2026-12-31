/* eslint-disable max-lines -- the tab is the one surface that owns the Discussion state machine (merge/sort, expansion settle, pagination, reply-focus scroll) AND the single own-comment write path (edit route push + one-step delete confirm) this slice defines; moving the write out would scatter the one path the design keeps in one place. */
// PR review Discussion tab body.
//
// State matrix (per S7b §6 Discussion + Batch F item 2):
//   - happy:        one merged ascending list of review threads and
//                   conversation comments; first page auto-loads,
//                   "Load more" paginates threads. Full re-sort of
//                   the entire loaded set on every update (R4: a
//                   later page can insert rows mid-list).
//   - filtered-empty: every row the page returned belongs to a
//                   blocked or muted author (the list owns the
//                   hidden-user filter). The list body renders the
//                   empty state this tab hands it and keeps its
//                   Load more / later-page retry footer, so the body
//                   never reads as blank. A distinct message needs a
//                   catalog key the translation slice owns.
//   - loading:      first page in flight; render `Skeleton`
//                   placeholders matching the row dimensions. A first
//                   page that is pending but PAUSED (offline, or a fetch
//                   that will never start) is not "in flight": it falls
//                   to the retryable state below so the tab never sits
//                   on a skeleton with no escape (spot check e7).
//   - retryable:    first page failed with a transient error;
//                   render `QueryError` with the standard Retry
//                   CTA wired to `refetch()`.
//   - permission:   first page failed with FORBIDDEN / UNAUTHORIZED;
//                   terminal message, no CTA (per the repo's
//                   rule that permanent permission errors must not
//                   offer a retry).
//   - not-found:    first page failed with NOT_FOUND; terminal
//                   message, no CTA (the PR is gone).
//   - reconnect:    first page failed with PRECONDITION_FAILED;
//                   terminal message pointing the user at the
//                   connect gate (the connect flow is owned by the
//                   screen-level `PrReviewConnectGate`, which is
//                   already mounted by the parent screen).
//   - empty:        first page returned zero threads AND zero
//                   conversation comments AND no terminal error;
//                   render `EmptyState` with copy covering both
//                   kinds and a "Review files" CTA that switches
//                   to the Files tab via `onRequestFiles`. When the
//                   server cut the conversation, the CTA is the
//                   provider link instead: the rest is on its page.
//
//   - bottom CTA:   the happy and empty views render a static
//                   "Comment on this pull request" bar under the
//                   body (`PrCommentCta`) that pushes the
//                   conversation-comment formSheet. The loading
//                   skeleton and the four terminal/error states
//                   render full-body with no bar.
//
//   - later-page error: a per-page refetch failure during a
//                       "Load more" tap. The current loaded
//                       items are kept and a small retry row
//                       renders at the bottom of the list.
//
// The component does NOT own a ScrollView — the tab is mounted
// inside the screen's tab shell and needs a fresh FlatList so the
// list can virtualize when a PR has hundreds of threads. (Same
// approach as the Files tab.)
//
// Happy-path list lives in discussion/pr-review-discussion-list.tsx
// (max-lines extraction). Expansion settle bookkeeping stays here.

import { useQueryClient } from '@tanstack/react-query';
import { type FlashListRef } from '@shopify/flash-list';
import { FolderOpen, MessageSquarePlus } from '@/components/ui/icons';
import { type Href, useIsFocused, useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';

import { CommentModerationProvider } from '@/components/pr-review/discussion/comment-moderation';
import { DiscussionMutationsProvider } from '@/components/pr-review/discussion/discussion-mutations';
import { PrReviewDiscussionList } from '@/components/pr-review/discussion/pr-review-discussion-list';
import { ProviderViewAction } from '@/components/pr-review/discussion/provider-view-action';
import { PrCommentCta } from '@/components/pr-review/discussion/pr-comment-cta';
import { providerPrSheetHref } from '@/components/pr-review/pr-review-provider-sheet-href';
import { PrReviewReconnectNotice } from '@/components/pr-review/pr-review-reconnect-notice';
import { PrReviewUnavailableActions } from '@/components/pr-review/pr-review-unavailable-actions';
import { CenteredState } from '@/components/centered-state';
import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { useConfirmDialog } from '@/components/ui/dialog';
import {
  type ConversationComment,
  type DiscussionListItem,
  isDiscussionEmpty,
  type PrCommentKind,
  type ReviewComment,
  type ReviewThread,
} from '@/lib/pr-review/discussion/review-discussion-types';
import { mergeDiscussionListItemsBySortKey } from '@/lib/pr-review/discussion/merge-discussion-list-items';
import { useMotionPolicy } from '@/lib/a11y/motion';
import {
  expandedForThread,
  expandThread,
  seedThreadExpansion,
  shouldDeferExpand,
  toggleThreadExpanded,
} from '@/lib/pr-review/discussion/thread-expansion';
import { usePrReviewDiscussionThreads } from '@/lib/pr-review/discussion/use-pr-review-discussion-threads';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { useDeletePrCommentMutation } from '@/lib/pr-review/discussion/use-pr-comment-crud-mutations';
import {
  isProviderRecoveryPlatform,
  type ProviderPrPlatform,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import { useReplyFocusScroll } from '@/lib/pr-review/discussion/use-reply-focus-scroll';
import { selectDiscussionTabView } from '@/components/pr-review/pr-review-discussion-tab-view';
import { prReviewQueryKeepsCachedData } from '@/lib/pr-review/classify-pr-review-query-state';
import { useDetailScreenBottomPadding, useStyleSideInsets } from '@/lib/screen-insets';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  connectionRefusesWrites,
  useCommittedConnectivityStatus,
} from '@/lib/hooks/use-offline-banner-state';

type PrReviewDiscussionTabProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /**
   * Invoked by the empty state to switch to the Files tab.
   * Optional; if absent, the CTA is hidden.
   */
  readonly onRequestFiles?: () => void;
};

const SKELETON_ROW_COUNT = 4;

// One shared empty reference for the common "first page carries no
// conversation comments" case. `retainConversationAcrossMounts` falls back to
// a brand-new `[]` literal on every call when nothing was retained, so a memo
// keyed on the raw `conversation` would re-merge and re-sort on every render of
// such a PR. Substituting this reference keeps the key stable when the set is
// empty; a non-empty conversation is already identity-stable (it is read from
// the memoized first page).
const EMPTY_CONVERSATION: readonly ConversationComment[] = [];

// The GitHub conversation-comment formSheet. GitLab and Bitbucket reach their
// own sibling route inside the provider layout (providerPrSheetHref) so
// the sheet mounts under the live provider scope; GitHub keeps the exact
// object-form push it shipped with (PR 6023).
const CONVERSATION_COMMENT_PATH =
  '/(app)/pr-review/[owner]/[repo]/[number]/conversation-comment' as const;

// The own-comment edit formSheet (s3/s4). The tab pushes it with the posted
// comment's body, so the sheet opens as the READ surface and Save is the
// UPDATE surface.
const COMMENT_EDIT_PATH = '/(app)/pr-review/[owner]/[repo]/[number]/comment-edit' as const;

/**
 * The not-found message names the object in the reader's own provider terms, so
 * a merge request is never called a pull request or the reverse. GitHub keeps
 * the terminal copy; the two provider scopes name the connection, because both
 * fold a connection failure into the same NOT_FOUND a removed item produces.
 */
const DISCUSSION_UNAVAILABLE_MESSAGE = {
  github: 'prReview.discussion.unavailableMessage',
  gitlab: 'prReview.terms.discussionUnavailableMessage',
  bitbucket: 'prReview.pullRequestDiscussionUnavailableMessage',
} as const satisfies Record<ProviderPrPlatform, string>;

export function PrReviewDiscussionTab({
  owner,
  repo,
  number,
  onRequestFiles,
}: PrReviewDiscussionTabProps) {
  const {
    query,
    queryKey,
    threads,
    conversation,
    conversationTruncated,
    threadCommentsTruncated,
    threadsTruncated,
    firstPageErrorState,
    laterPageError,
  } = usePrReviewDiscussionThreads({
    owner,
    repo,
    number,
  });

  const queryClient = useQueryClient();
  // The review layout keeps retained pages out of prefix invalidation so a
  // foreground regain honors their staleTime; the mounted Discussion tab
  // refreshes page one itself while keeping the retained pages until it arrives.
  useRouteForegroundRefresh(
    [[['githubPrReview', 'listReviewThreads']], [['providerReview', 'listDiscussions']]],
    {
      recoveryScope: false,
      onRefresh: () => reconcileFirstPage(queryClient, queryKey, { exact: true }),
    }
  );

  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  // GitLab calls this a merge request; GitHub and Bitbucket both say pull
  // request, so the three provider-named strings below switch on that term
  // alone rather than forking the tab per provider.
  const { ref } = useProviderPrScope({ owner, repo, number });
  const isMergeRequest = ref.platform === 'gitlab';
  const connectivity = useCommittedConnectivityStatus();
  const { push: pushRoute } = useRouter();

  // s4: the tab is the only place that owns the own-comment writes. Edit pushes
  // the `comment-edit` formSheet (which reads the body and saves the update);
  // delete asks exactly one confirmation, then runs the optimistic mutation.
  const { mutate: deleteComment } = useDeletePrCommentMutation();

  const [expansion, setExpansion] = useState<Record<string, boolean>>({});
  const [suppressContentPosition, setSuppressContentPosition] = useState(false);
  const expansionRef = useRef(expansion);
  const listRef = useRef<FlashListRef<DiscussionListItem>>(null);
  const settleGenerationRef = useRef(0);
  const settleThreadIdRef = useRef<string | null>(null);
  const { scrollAnimated } = useMotionPolicy();
  // Keyboard-open reply focus: scroll the focused thread row above the
  // keyboard-lifted CTA bar so the reply input and its submit button stay
  // usable (the CTA must stay visible and tappable above the keyboard). The
  // scroll anchors on the list's viewport commit, not a guessed frame
  // (useReplyFocusScroll).
  const replyScroll = useReplyFocusScroll(listRef);
  // Handler wiring for the list's focus-scroll props (the hook's own method
  // names follow its protocol, the JSX handlers follow the handle* rule).
  const handleReplyInputFocus = replyScroll.markFocus;
  const handleViewportLayout = replyScroll.onViewportLayout;
  // The CTA bar lifts on GLOBAL keyboard events; while another surface owns
  // the keyboard (the conversation-comment formSheet) that lift only shrinks
  // the list viewport behind the sheet and parks the last thread's reply
  // field under the bar (uxs3 spot check, e4-confirm-discard). Lift only
  // while this tab's screen is focused.
  const isFocused = useIsFocused();
  // Bottom clearance for the non-list chrome (loading, empty, and every
  // first-page error state) so the last control clears the system bar.
  const bottomPadding = useDetailScreenBottomPadding();
  // Landscape: side insets keep the loading skeleton cards clear of the
  // sensor housing. Spread only when nonzero: the skeleton wrapper's `px-4`
  // className gutter must survive portrait untouched (inline style wins over
  // className). Same treatment as the diff floating-actions bar.
  const insets = useStyleSideInsets();

  // Full re-sort of every loaded thread + first-page conversation comments
  // (R4: "Load more" may insert rows mid-list; accepted). Both inputs are
  // identity-stable (`threads` is memoized on `pages`; `conversation` is the
  // retained first page, or EMPTY_CONVERSATION when the PR has none), so
  // memoize the merge: an expand tap, optimistic reaction or reply focus must
  // not re-merge and re-sort the whole loaded set.
  // The merge parses each item's timestamp once (merge-discussion-list-items.ts).
  const stableConversation = conversation.length === 0 ? EMPTY_CONVERSATION : conversation;
  const listItems = useMemo(
    () => mergeDiscussionListItemsBySortKey(threads, stableConversation),
    [threads, stableConversation]
  );

  // Single write path: the ref is the tap-time source of truth (render-closure
  // state can lag a queued update on rapid taps). Stable identity so the row
  // memos are not invalidated by a tab re-render.
  const applyExpansion = useCallback((next: Record<string, boolean>) => {
    expansionRef.current = next;
    setExpansion(next);
  }, []);

  // First-sight seeding: a resolve/unresolve must NOT change expansion (see
  // thread-expansion.ts). No-op on the loading branch (threads is []).
  useEffect(() => {
    const seeded = seedThreadExpansion(expansionRef.current, threads);
    if (seeded !== expansionRef.current) {
      applyExpansion(seeded);
    }
  }, [applyExpansion, threads]);

  // A data change mid-settle (load-more re-sort, optimistic mutation) cancels the
  // settle: the captured scroll index can point at a different row after a re-sort.
  // The user taps again; a wrong-row settle is worse.
  useEffect(() => {
    settleGenerationRef.current += 1;
    settleThreadIdRef.current = null;
  }, [threads]);

  // Unmount cancels any in-flight settle.
  useEffect(
    () => () => {
      settleGenerationRef.current += 1;
      settleThreadIdRef.current = null;
    },
    []
  );

  const invalidateSettle = useCallback(() => {
    settleGenerationRef.current += 1;
    settleThreadIdRef.current = null;
  }, []);

  const handleToggleExpand = useCallback(
    (thread: ReviewThread, index: number) => {
      // Same-thread retap during an in-flight settle: cancel that settle, then run
      // THIS tap's path below (cancel + supersede — never two concurrent settles,
      // and exactly one expand results, which E2E flow 7a asserts).
      if (settleThreadIdRef.current === thread.threadId) {
        invalidateSettle();
      }
      const expanded = expandedForThread(expansionRef.current, thread.threadId, thread.isResolved);
      if (!expanded) {
        const layout = listRef.current?.getLayout(index);
        const rowTop = layout ? layout.y + (listRef.current?.getFirstItemOffset() ?? 0) : null;
        const offset = listRef.current?.getAbsoluteLastScrollOffset() ?? 0;
        if (shouldDeferExpand(rowTop, offset)) {
          settleGenerationRef.current += 1;
          const generation = settleGenerationRef.current;
          settleThreadIdRef.current = thread.threadId;
          void (async () => {
            // Settle target, verified on-device (iOS, calibrated ±1.3pt — E2E r3):
            // maintainVisibleContentPosition anchors the first FULLY visible row, and a
            // row parked at the visible top edge still loses the anchor to the next row —
            // the expansion then scrolls the list by the full expansion height and the
            // tapped header flies off screen. viewOffset: +firstItemOffset parks the row
            // ~|firstItemOffset| below the viewport top (fully inside the visible region,
            // with rows above it visible), so a row above stays the anchor and the
            // post-expand adjustment measures ≈ 0; the header never leaves the screen.
            const firstItemOffset = listRef.current?.getFirstItemOffset() ?? 0;
            await listRef.current?.scrollToIndex({
              index,
              viewPosition: 0,
              viewOffset: firstItemOffset,
              animated: scrollAnimated,
            });
            if (settleGenerationRef.current === generation) {
              settleThreadIdRef.current = null;
              // Android only: suppress maintainVisibleContentPosition for exactly
              // the expand commit. Measured across E2E rounds r1-r5: every
              // top-clipped flight equals the expansion height — the post-expand
              // native mVCP adjustment, not a settle-target error. Android's
              // shallower park loses the anchor without this (r4); with it the
              // adjustment cannot fire (r5: all Android flows pass). iOS must
              // NOT cycle the prop: removing and re-adding native mVCP blanks
              // the whole list (r5, deterministic -997949 offset), and iOS's
              // deeper park is anchor-safe without suppression (r4: 3/3 pass).
              if (Platform.OS === 'android') {
                setSuppressContentPosition(true);
              }
              applyExpansion(expandThread(expansionRef.current, thread.threadId));
              setTimeout(() => {
                setSuppressContentPosition(false);
              }, 150);
            }
          })();
          return;
        }
      }
      applyExpansion(
        toggleThreadExpanded(expansionRef.current, thread.threadId, thread.isResolved)
      );
    },
    [applyExpansion, invalidateSettle, scrollAnimated]
  );

  // ── First-page error / terminal states ─────────────────────────────
  const isEmpty = isDiscussionEmpty(threads, conversation);
  // A recoverable first-page failure (retryable, a gateway failure, or a read
  // that never reached the server) with already-loaded rows keeps them: the
  // error renders as a later-page retry footer, not a tab-level blank. Losing
  // the connection is not a reason to drop what the reader already had.
  const retainedContentError =
    !isEmpty &&
    firstPageErrorState !== null &&
    prReviewQueryKeepsCachedData(firstPageErrorState.kind);
  const view = selectDiscussionTabView({
    firstPageErrorState: retainedContentError ? null : firstPageErrorState,
    isPending: query.isPending && isEmpty,
    // A pending page whose fetch is paused (offline, or a fetch that will
    // never start) has no end — a failure state, not the skeleton (spot check
    // e7), and the connection's own when it is the cause.
    isPaused: query.isPaused,
    isOffline: connectivity === 'offline',
    isEmpty,
  });

  const openConversationComment = () => {
    // The provider route registers its own `conversation-comment` sheet: the
    // GitHub literal would leave the provider scope and mount the GitHub
    // layout with the GitHub-shaped triple (a GitLab project path has no
    // `owner`/`repo` split).
    if (ref.platform !== 'github') {
      pushRoute(providerPrSheetHref(ref, 'conversation-comment'));
      return;
    }
    const href: Href = {
      pathname: CONVERSATION_COMMENT_PATH,
      params: { owner, repo, number },
    };
    pushRoute(href);
  };

  // Own-comment edit / delete are GitHub-only: the two procedures live on
  // `githubPrReview` and no provider note-edit seam exists, so the provider
  // arms withhold the callbacks entirely and their rows keep today's
  // read-only affordances (s4).
  const canWriteOwnComments = ref.platform === 'github';

  const handleEditComment = useCallback(
    (comment: ReviewComment, kind: PrCommentKind) => {
      const href: Href = {
        pathname: COMMENT_EDIT_PATH,
        params: {
          owner,
          repo,
          number,
          commentId: String(comment.commentId),
          kind,
          body: comment.bodyMarkdown,
        },
      };
      pushRoute(href);
    },
    [owner, repo, number, pushRoute]
  );

  const handleDeleteComment = useCallback(
    (comment: ReviewComment, kind: PrCommentKind) => {
      confirm({
        title: t('prReview.discussion.deleteCommentTitle'),
        message: t('prReview.discussion.deleteCommentMessage'),
        confirmLabel: t('common.delete'),
        onConfirm: () => {
          // Confirmed offline: fail the confirmed destructive action at once
          // with the retryable copy instead of starting a write React Query
          // pauses. Without this the row is optimistically removed while the
          // write is paused (a false success, lost if the app is killed
          // before reconnect, and the row reappears later), and the user gets
          // no failure feedback from a confirmed delete (ux2 spot check).
          // The row stays, nothing is pending, and the same row action
          // retries once the banner clears.
          if (connectionRefusesWrites()) {
            announcingToast.error(t('prReview.discussion.commentDeleteFailed'));
            return;
          }
          deleteComment({ owner, repo, number, commentId: comment.commentId, kind });
        },
      });
    },
    [confirm, deleteComment, owner, repo, number, t]
  );

  // The bottom CTA bar is static chrome for the two content-bearing views
  // only (happy list + empty). The loading skeleton and the four
  // terminal/error states render exactly as before — full-body, no bar.
  const withCommentCta = (body: ReactNode) => (
    <View className="flex-1">
      <View className="flex-1">{body}</View>
      <PrCommentCta onPress={openConversationComment} keyboardLift={isFocused} />
      {dialog}
    </View>
  );

  // Any server truncation marker means the loaded comments are a prefix of the
  // discussion; the rest is on the provider's page, so that page is the empty
  // body's way out. A complete discussion keeps the Files action.
  const loadedCommentCount =
    conversation.length + threads.reduce((total, thread) => total + thread.comments.length, 0);
  const threadDiscussionTruncated = threadCommentsTruncated || threadsTruncated;
  const conversationCut = conversationTruncated && conversation.length > 0;
  const discussionCut = conversationCut || threadDiscussionTruncated;
  // The empty body's one way out, in that order.
  let emptyAction: ReactNode = null;
  if (discussionCut) {
    emptyAction = <ProviderViewAction prRef={ref} />;
  } else if (onRequestFiles) {
    emptyAction = (
      <StateAction
        label={t('prReview.discussion.reviewFiles')}
        icon={FolderOpen}
        onPress={onRequestFiles}
      />
    );
  }

  // The tab owns the empty copy for both the empty view and the list, whose
  // blocked / muted filter can remove every row the page returned. The list
  // renders this node instead of its rows when that happens, so the body never
  // reads as blank.
  const emptyState = (
    <EmptyState
      icon={MessageSquarePlus}
      title={t('prReview.discussion.noDiscussion')}
      description={
        isMergeRequest
          ? t('prReview.terms.noDiscussionDescription')
          : t('prReview.discussion.noDiscussionDescription')
      }
      action={emptyAction}
    />
  );

  if (view.kind === 'permission') {
    return (
      <>
        <QueryError
          variant="permission"
          message={
            isMergeRequest
              ? t('prReview.terms.discussionAccessDenied')
              : t('prReview.discussion.accessDeniedMessage')
          }
        />
        {dialog}
      </>
    );
  }
  if (view.kind === 'not-found') {
    // GitLab folds its connection failures into the same NOT_FOUND a deleted
    // merge request produces, so provider scopes offer the read retry and the
    // connection check instead of a dead end (GitHub keeps the terminal copy).
    const isProviderScope = isProviderRecoveryPlatform(ref.platform);
    const unavailableMessage = t(DISCUSSION_UNAVAILABLE_MESSAGE[ref.platform]);
    return (
      <>
        <QueryError
          variant="not-found"
          title={t('prReview.discussion.unavailable')}
          message={unavailableMessage}
          action={
            isProviderScope ? (
              <PrReviewUnavailableActions
                onRetry={() => {
                  void query.refetch();
                }}
                isRetrying={query.isFetching}
              />
            ) : undefined
          }
        />
        {dialog}
      </>
    );
  }
  if (view.kind === 'reconnect') {
    return (
      <>
        <CenteredState contentContainerClassName={SCREEN_GUTTER_CLASS}>
          <PrReviewReconnectNotice />
        </CenteredState>
        {dialog}
      </>
    );
  }
  if (view.kind === 'offline') {
    // The read never reached the server (or the device is offline before the
    // first page started): name the connection, not the backend, and keep the
    // Retry a restored network makes useful.
    return (
      <>
        <QueryError
          variant="offline"
          onRetry={() => {
            void query.refetch();
          }}
          isRetrying={query.isFetching}
        />
        {dialog}
      </>
    );
  }
  if (view.kind === 'retryable') {
    return (
      <>
        <QueryError
          variant="server"
          title={t('prReview.discussion.couldNotLoad')}
          onRetry={() => {
            void query.refetch();
          }}
          isRetrying={query.isFetching}
        />
        {dialog}
      </>
    );
  }
  if (view.kind === 'service-unavailable') {
    return (
      <>
        <QueryError
          variant="server"
          title={t('prReview.reviewServiceUnavailable')}
          message={t('prReview.reviewServiceUnavailableDescription')}
          onRetry={() => {
            void query.refetch();
          }}
          isRetrying={query.isFetching}
        />
        {dialog}
      </>
    );
  }

  // ── Loading (first page in flight) ─────────────────────────────────
  if (view.kind === 'loading') {
    return (
      <View
        accessibilityLabel={t('prReview.discussion.loading')}
        className="flex-1 gap-3 px-4 pt-3"
        style={{
          paddingBottom: bottomPadding,
          ...(insets.left > 0 ? { paddingLeft: insets.left } : undefined),
          ...(insets.right > 0 ? { paddingRight: insets.right } : undefined),
        }}
      >
        {Array.from({ length: SKELETON_ROW_COUNT }).map((_, index) => (
          // eslint-disable-next-line react/no-array-index-key -- skeleton placeholders have no stable id
          <Card key={index} className="gap-2">
            <Skeleton className="h-3 w-1/2" />
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-6 w-2/3" />
          </Card>
        ))}
        {dialog}
      </View>
    );
  }

  // An empty normalized page can still have more discussion to load. Keep
  // the list's empty message and pagination footer reachable in that case.
  // The node is the same `emptyState` this tab owns and hands to the list, so
  // the copy stays on one surface instead of being duplicated inline.
  if (view.kind === 'empty' && !query.hasNextPage && !query.isFetchingNextPage && !laterPageError) {
    return withCommentCta(emptyState);
  }

  // ── Happy / paginated list ─────────────────────────────────────────
  return withCommentCta(
    <CommentModerationProvider>
      <DiscussionMutationsProvider prRef={ref}>
        <PrReviewDiscussionList
          owner={owner}
          repo={repo}
          number={number}
          listItems={listItems}
          listRef={listRef}
          emptyState={emptyState}
          expansion={expansion}
          suppressContentPosition={suppressContentPosition}
          onToggleExpand={handleToggleExpand}
          onScrollBeginDrag={() => {
            invalidateSettle();
            // A user drag wins over the keyboard-open reply park: drop the
            // pending focus scroll (useReplyFocusScroll).
            replyScroll.invalidate();
          }}
          hasNextPage={query.hasNextPage}
          isFetchingNextPage={query.isFetchingNextPage}
          laterPageError={laterPageError || retainedContentError}
          truncatedConversationCount={
            discussionCut && loadedCommentCount > 0 ? loadedCommentCount : null
          }
          onLoadMore={() => {
            void query.fetchNextPage();
          }}
          onRetryLoadMore={() => {
            // `laterPageError` also covers a failed refetch of cached pages,
            // which must re-run `refetch()` rather than append the next page
            // (or do nothing once the last loaded page has no next cursor).
            if (!retainedContentError && query.isFetchNextPageError) {
              void query.fetchNextPage();
            } else {
              void query.refetch();
            }
          }}
          onReplyInputFocus={handleReplyInputFocus}
          onViewportLayout={handleViewportLayout}
          onEditComment={canWriteOwnComments ? handleEditComment : undefined}
          onDeleteComment={canWriteOwnComments ? handleDeleteComment : undefined}
        />
      </DiscussionMutationsProvider>
    </CommentModerationProvider>
  );
}
