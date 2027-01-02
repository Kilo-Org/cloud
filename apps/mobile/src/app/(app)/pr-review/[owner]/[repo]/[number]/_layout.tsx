import { useQueryClient } from '@tanstack/react-query';
import { type Href, Stack, useLocalSearchParams } from 'expo-router';
import { type ReactNode, useCallback, useMemo } from 'react';
import { Platform } from 'react-native';
import { appScreenLayout } from '@/components/app-screen-layout';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { PrReviewConnectGate } from '@/components/pr-review/pr-review-connect-gate';
import { FeedbackPromptProvider } from '@/components/use-feedback-prompt';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import {
  pendingReviewDraftKey,
  PendingReviewProvider,
} from '@/lib/pr-review/pending-review-provider';
import { prMergeSheetOptions } from '@/lib/pr-review/merge/merge-sheet-options';
import { githubPrRef } from '@/lib/pr-review/provider-pr-ref';
import { useFormSheetScreenOptions } from '@/lib/form-sheet';
import { useStableFormSheetScreenOptions } from '@/lib/form-sheet-options';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { parseParam, parsePositiveIntParam } from '@/lib/route-params';

type Params = {
  owner: string;
  repo: string;
  number: string;
};

const STACK_SCREEN_OPTIONS = { headerShown: false } as const;

/**
 * Retained infinite pages, expanded diff context, and the inbox stay in this
 * layout's render-recovery scope but are kept out of the layout's foreground
 * prefix invalidation so a regain does not refetch every retained page. The
 * mounted Files and Discussion tabs reconcile their own page one, and the
 * inbox screen owns its own refresh.
 */
const GITHUB_PR_DETAIL_FOREGROUND_REFRESH_EXCLUDE: readonly (readonly unknown[])[] = [
  [['githubPrReview', 'listFiles']],
  [['githubPrReview', 'listReviewThreads']],
  [['githubPrReview', 'getFileLines']],
  [['githubPrReview', 'listInbox']],
];

/**
 * Subscribes to the authenticated identity inside the provider boundary, not
 * the layout root. `useCurrentUserId` re-renders on every online-manager flip
 * and `user.getMe` update; keeping that subscription below the layout leaves
 * the Stack element passed as `children` untouched across those updates, so
 * navigation and presented-sheet state survive them.
 */
function PendingReviewIdentityGate({
  draftEntityKey,
  children,
}: {
  readonly draftEntityKey: string;
  readonly children: ReactNode;
}) {
  const { userId } = useCurrentUserId();
  return (
    <PendingReviewProvider userId={userId} draftEntityKey={draftEntityKey}>
      {children}
    </PendingReviewProvider>
  );
}

/**
 * Param guard + provider hoist for the PR review surface. Every route
 * under `[number]/` is a descendant of this layout, so rejecting an
 * invalid owner/repo/number here blocks all of them before any
 * query/mutation runs. The four sheet routes are registered as siblings
 * INSIDE this layout so they all see the same `PendingReviewProvider`
 * context (the provider lifetime is the mounted navigation entry, so
 * pending comments survive opening/closing the sheets and the back
 * stack, but clear when the user leaves the PR entirely).
 *
 * The provider itself resets its in-memory items and hydration state when
 * `userId` or `draftEntityKey` changes in place, so an account change (or a
 * different PR, via the route) isolates queues without remounting the Stack.
 * Pending comments are persisted per user and per PR under `draft:<userId>`.
 */
export default function PrReviewNumberLayout() {
  const params = useLocalSearchParams<Params>();
  const owner = parseParam(params.owner);
  const repo = parseParam(params.repo);
  const number = parsePositiveIntParam(params.number);
  const sheetOptions = useStableFormSheetScreenOptions({
    ...useFormSheetScreenOptions(),
    sheetInitialDetentIndex: 'last' as const,
  });
  const mergeSheetOptions = useMemo(
    () => prMergeSheetOptions(sheetOptions, Platform.OS),
    [sheetOptions]
  );
  const queryClient = useQueryClient();
  const refresh = useCallback(
    () =>
      reconcileFirstPage(queryClient, [['githubPrReview']], {
        excludeQueryKeys: GITHUB_PR_DETAIL_FOREGROUND_REFRESH_EXCLUDE,
      }),
    [queryClient]
  );
  useRouteForegroundRefresh([[['githubPrReview']]], { onRefresh: refresh });

  // Lowercased inside the helper, like the recent-PR and viewed-file stores,
  // so the same PR reached with different owner/repo casing keeps one queue.
  const prRef = useMemo(
    () => (owner && repo && number !== null ? githubPrRef(owner, repo, number) : null),
    [owner, repo, number]
  );
  const draftEntityKey = useMemo(
    () => (owner && repo && number !== null ? pendingReviewDraftKey(owner, repo, number) : null),
    [owner, repo, number]
  );

  if (!owner || !repo || number === null || !prRef || !draftEntityKey) {
    return <InvalidRouteState backTo={'/(app)/pr-review' as Href} />;
  }

  // The Stack is created here, at the route's stable render level, and passed
  // through the identity gate as children: the gate re-renders on identity or
  // connectivity changes without remounting the Stack subtree.
  const stack = (
    <Stack screenLayout={appScreenLayout} screenOptions={STACK_SCREEN_OPTIONS}>
      {/* Register the overview first: unregistered routes sort after
          registered siblings, so without this the initial screen is the
          comment-composer formSheet instead of the PR overview. */}
      <Stack.Screen name="index" />
      <Stack.Screen name="comment-composer" options={sheetOptions} />
      <Stack.Screen name="conversation-comment" options={sheetOptions} />
      <Stack.Screen name="comment-edit" options={sheetOptions} />
      <Stack.Screen name="review-submit" options={sheetOptions} />
      <Stack.Screen name="merge" options={mergeSheetOptions} />
      <Stack.Screen name="file-navigator" options={sheetOptions} />
    </Stack>
  );

  // The connect gate wraps every PR-review surface, including this nested
  // route reached directly by deep link / chat tap, so a disconnected or
  // revoked user can never reach the authenticated queries and mutations.
  // The prompt provider sits outside the gate: the review-submit sheet
  // requests the one-time post-submit prompt through it, and the host must
  // stay mounted across that sheet's dismissal (see `FeedbackPromptProvider`).
  return (
    <FeedbackPromptProvider>
      <PrReviewConnectGate prRef={prRef}>
        <PendingReviewIdentityGate draftEntityKey={draftEntityKey}>
          {stack}
        </PendingReviewIdentityGate>
      </PrReviewConnectGate>
    </FeedbackPromptProvider>
  );
}
