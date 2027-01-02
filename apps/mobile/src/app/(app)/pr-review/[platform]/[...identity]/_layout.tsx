import { useQueryClient } from '@tanstack/react-query';
import {
  type Href,
  Redirect,
  Stack,
  useGlobalSearchParams,
  useLocalSearchParams,
} from 'expo-router';
import { type ReactNode, useCallback, useMemo } from 'react';
import { Platform } from 'react-native';

import { appScreenLayout } from '@/components/app-screen-layout';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { PrReviewConnectGate } from '@/components/pr-review/pr-review-connect-gate';
import { FeedbackPromptProvider } from '@/components/use-feedback-prompt';
import { useFormSheetScreenOptions } from '@/lib/form-sheet';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { providerStatusOrganizationId } from '@/lib/hooks/provider-status-query';
import { useOrganization } from '@/lib/organization-context';
import {
  PendingReviewProvider,
  resolveProviderPendingReviewDraftKey,
} from '@/lib/pr-review/pending-review-provider';
import { prMergeSheetOptions } from '@/lib/pr-review/merge/merge-sheet-options';
import {
  parseProviderPrRoute,
  type ProviderPrRef,
  providerPrRoutePath,
  ProviderPrScopeProvider,
  useResolvedGitLabInstanceUrl,
} from '@/lib/pr-review/provider-pr-ref';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { parseParam } from '@/lib/route-params';

type Params = {
  platform: string;
  identity: string[];
  instance?: string;
};

/**
 * Retained infinite pages, expanded diff context, and the inbox stay in this
 * layout's render-recovery scope but are kept out of the layout's foreground
 * prefix invalidation so a regain does not refetch every retained page. The
 * mounted Files and Discussion tabs reconcile their own page one, and the
 * inbox screen owns its own refresh.
 */
const PROVIDER_PR_DETAIL_FOREGROUND_REFRESH_EXCLUDE: readonly (readonly unknown[])[] = [
  [['providerReview', 'listFiles']],
  [['providerReview', 'listDiscussions']],
  [['providerReview', 'getFileLines']],
  [['providerReview', 'listInbox']],
];

function ProviderPendingReviewBoundary({
  ref,
  organizationId,
  userId,
  children,
}: Readonly<{
  ref: ProviderPrRef;
  organizationId: string | null;
  userId?: string;
  children: ReactNode;
}>) {
  const resolvedInstanceUrl = useResolvedGitLabInstanceUrl();
  const normalizedOrgId = providerStatusOrganizationId(organizationId);
  const draftEntityKey = resolveProviderPendingReviewDraftKey(ref, {
    organizationId: normalizedOrgId,
    resolvedInstanceUrl,
  });
  // No status-derived key here: the provider resets its queue in place when
  // its identity changes, so a status transition that flips `draftEntityKey`
  // (for example while the connection check is reloading) must not remount the
  // Stack and tear down a presented form sheet with unsaved input.
  return (
    <PendingReviewProvider userId={userId} draftEntityKey={draftEntityKey}>
      {children}
    </PendingReviewProvider>
  );
}

/**
 * Param guard + scope hoist for the provider PR-review surface.
 *
 * The route is `[platform]/[...identity]`, where the LAST identity segment is
 * the number (a GitLab MR iid, a Bitbucket PR id) and everything before it is
 * the project path — a GitLab FULL nested path (`group/sub/repo`) or a
 * Bitbucket `workspace/repo`. `parseProviderPrRoute` validates every segment,
 * so a hand-built deep link with a missing, repeated or non-numeric segment
 * never reaches a query.
 *
 * GitHub keeps its original `[owner]/[repo]/[number]` route untouched — this
 * layout only redirects a hand-built `/pr-review/github/...` link there so
 * that surface, its connect gate and its write sheets stay exactly as they
 * were.
 *
 * The scope (ref + organization) is published in context rather than threaded
 * through props: the diff list, the file navigator and the discussion tree
 * take the GitHub-shaped `owner`/`repo`/`number` triple, and reading the real
 * ref from context moves their queries to the right provider without a
 * per-provider copy of that tree.
 */
export default function ProviderPrReviewLayout() {
  const params = useLocalSearchParams<Params>();
  // The GitLab instance rides as a QUERY param (`?instance=`), and a layout's
  // local params carry only its own path segments — the platform and the
  // catch-all identity. Read the query from the global params, or the pasted
  // self-managed host never reaches the scope the connect gate names it from.
  const query = useGlobalSearchParams<{ instance?: string | string[] }>();
  const platform = parseParam(params.platform) ?? '';
  // A catch-all param is a fresh array on every render; the joined form is a
  // stable dependency, and a `/` inside a segment is percent-encoded by
  // `providerPrRoutePath`, so splitting it back is lossless.
  const identity = Array.isArray(params.identity)
    ? params.identity.join('/')
    : (parseParam(params.identity) ?? '');
  const instance = parseParam(query.instance) ?? '';
  const { organizationId } = useOrganization();
  const sheetOptions = { ...useFormSheetScreenOptions(), sheetInitialDetentIndex: 'last' as const };
  const mergeSheetOptions = prMergeSheetOptions(sheetOptions, Platform.OS);
  const { userId } = useCurrentUserId();
  const queryClient = useQueryClient();
  const refresh = useCallback(
    () =>
      reconcileFirstPage(queryClient, [['providerReview']], {
        excludeQueryKeys: PROVIDER_PR_DETAIL_FOREGROUND_REFRESH_EXCLUDE,
      }),
    [queryClient]
  );
  useRouteForegroundRefresh([[['providerReview']]], { onRefresh: refresh });

  const ref = useMemo(
    () =>
      parseProviderPrRoute({
        platform,
        identity: identity.split('/'),
        instance: instance || undefined,
      }),
    [platform, identity, instance]
  );
  const scope = useMemo(() => (ref ? { ref, organizationId } : null), [ref, organizationId]);

  if (!ref || !scope) {
    return <InvalidRouteState backTo={'/(app)/pr-review' as Href} />;
  }

  if (ref.platform === 'github') {
    return <Redirect href={providerPrRoutePath(ref)} />;
  }

  return (
    // The prompt provider sits outside the gate: the review-submit sheet
    // requests the one-time post-submit prompt through it, and the host must
    // stay mounted across that sheet's dismissal (see `FeedbackPromptProvider`).
    <FeedbackPromptProvider>
      <ProviderPrScopeProvider value={scope}>
        {/* The provider-aware connect gate (s7): a disconnected reader can
            never reach the authenticated queries and mutations below, and a
            Bitbucket personal scope gets the terminal org-only explanation
            instead of a retry that could not succeed. */}
        <PrReviewConnectGate platform={ref.platform} organizationId={organizationId} prRef={ref}>
          <ProviderPendingReviewBoundary ref={ref} organizationId={organizationId} userId={userId}>
            <Stack screenLayout={appScreenLayout} screenOptions={{ headerShown: false }}>
              {/* Register the overview first, exactly like the GitHub layout:
                  unregistered routes sort after registered siblings, so without
                  this the initial screen is the comment-composer formSheet
                  instead of the PR/MR overview. */}
              <Stack.Screen name="index" />
              {/* The write sheets (s6) are siblings of the GitHub route's
                  sheets: they mount inside this layout, so they see the provider
                  scope and this PR's single `PendingReviewProvider` queue. The
                  conversation-comment sheet (PR 6023 parity) is the Discussion
                  tab's bottom CTA; without it that CTA pushes the GitHub-only
                  sibling and leaves the provider scope. Its GitHub twin is
                  `[owner]/[repo]/[number]/conversation-comment`. */}
              <Stack.Screen name="comment-composer" options={sheetOptions} />
              <Stack.Screen name="conversation-comment" options={sheetOptions} />
              <Stack.Screen name="review-submit" options={sheetOptions} />
              <Stack.Screen name="merge" options={mergeSheetOptions} />
              <Stack.Screen name="file-navigator" options={sheetOptions} />
            </Stack>
          </ProviderPendingReviewBoundary>
        </PrReviewConnectGate>
      </ProviderPrScopeProvider>
    </FeedbackPromptProvider>
  );
}
