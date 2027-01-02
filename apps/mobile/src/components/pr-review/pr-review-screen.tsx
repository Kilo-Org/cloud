import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useFocusEffect, useRouter } from 'expo-router';
import { Check, GitMerge, GitPullRequest, Share as ShareIcon } from '@/components/ui/icons';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Share, View } from 'react-native';
import { RefreshControl } from '@/components/ui/refresh-control';

import { PrMergePartialSuccessBanner } from '@/components/pr-review/merge/pr-merge-partial-success-banner';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PrReviewDiscussionTab } from '@/components/pr-review/pr-review-discussion-tab';
import { PrReviewFilesTab } from '@/components/pr-review/pr-review-files-tab';
import { PrReviewOverview } from '@/components/pr-review/pr-review-overview';
import {
  type PrReviewTabId,
  PrReviewTabSelector,
} from '@/components/pr-review/pr-review-tab-selector';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import {
  defaultMergeMethodFor,
  getMergeabilityStatus,
} from '@/lib/pr-review/merge/merge-blocked-reasons';
import { isValidHeadSha, normalizeHeadSha } from '@/lib/pr-review/merge/head-sha';
import { consumeMergePartialSuccess } from '@/lib/pr-review/merge/merge-result-banner-store';
import { resolvePrReviewQueryFailure } from '@/lib/pr-review/classify-pr-review-query-state';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSideInsetStyle } from '@/lib/screen-insets';
import {
  usePrReviewInboxBack,
  usePrReviewInboxHardwareBack,
} from '@/lib/pr-review/pr-review-inbox-back';
import { selectOverviewWebUrl, useProviderPrQueries } from '@/lib/pr-review/provider-pr-queries';
import {
  providerPrSheetHref,
  providerPrTriple,
  providerPrWebUrl,
  ProviderPrWebUrlProvider,
} from '@/lib/pr-review/provider-pr-ref';
import { markRecentPrFailed, upsertRecentPr } from '@/lib/pr-review/recent-prs';

const REVIEW_SUBMIT_PATH = '/(app)/pr-review/[owner]/[repo]/[number]/review-submit' as const;
const MERGE_PATH = '/(app)/pr-review/[owner]/[repo]/[number]/merge' as const;
const TABS_WITHOUT_A_REQUEST: readonly PrReviewTabId[] = ['files', 'discussion'];
const NO_DISABLED_TABS: readonly PrReviewTabId[] = [];

type PrReviewScreenProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
};

/**
 * Tab shell for the PR review surface. S5 owns:
 *  - the tab container API (PrReviewTabSelector + per-tab body slots)
 *  - the local tab state
 *  - pull-to-refresh across the Overview + Checks queries
 *  - the recents title backfill (upsertRecentPr with the real title
 *    on the first successful `getPullRequest`).
 *
 * Provider parameterization (s5): the screen reads its identity from the
 * provider scope published by the route (`useProviderPrQueries`), so the same
 * tree renders a GitHub pull request, a GitLab merge request and a Bitbucket
 * pull request. The `owner`/`repo`/`number` props stay the GitHub route's
 * contract and are the fallback scope when no provider route is above.
 *
 * The screen intentionally fetches the PR DTO once and passes the
 * `headSha` and `changedFiles` down to the Files tab so the placeholder
 * can show useful info and S6b can drop in without a new fetch layer.
 * S6b and S7b own the file/diff and discussion bodies respectively;
 * S8 owns the merge section that mounts in the slot inside
 * `PrReviewOverview`.
 */
export function PrReviewScreen({ owner, repo, number }: PrReviewScreenProps) {
  const queries = useProviderPrQueries({ owner, repo, number });
  const queryClient = useQueryClient();
  const router = useRouter();
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const { t } = useTranslation();
  const [tab, setTab] = useState<PrReviewTabId>('overview');
  const [refreshing, setRefreshing] = useState(false);
  // Deep-linked PRs mount on top of the tab anchor, where a plain pop would
  // leave PR review for Home; both Back affordances dismiss to the inbox.
  const backToInbox = usePrReviewInboxBack();
  usePrReviewInboxHardwareBack();

  // P1-F-46b: push the review-submit route with the same params the
  // Files-tab `PrDiffFloatingActions` uses, so a clean PR (no queued
  // comments) can still be approved from the Overview tab. On a provider
  // arm the sheet is a sibling of the ref's own route (s6), so the push
  // carries the provider identity through the provider route.
  const openReviewSubmit = useCallback(() => {
    const href: Href =
      queries.ref.platform === 'github'
        ? { pathname: REVIEW_SUBMIT_PATH, params: { owner, repo, number } }
        : providerPrSheetHref(queries.ref, 'review-submit');
    router.push(href);
  }, [router, owner, repo, number, queries.ref]);

  // P0-B-08: post-merge "branch delete failed" partial-success banner.
  // The merge sheet writes the reason into the in-memory store right
  // before dismissing; we consume it on every focus so the banner
  // appears once after the user navigates back, then disappears (and
  // does not re-flash on re-focus) thanks to consume-on-read semantics.
  const [partialMergeReason, setPartialMergeReason] = useState<string | null>(null);
  useFocusEffect(
    useCallback(() => {
      const value = consumeMergePartialSuccess(queries.ref);
      setPartialMergeReason(value?.reason ?? null);
    }, [queries.ref])
  );

  // The screen owns the PR query so it can drive the recents backfill
  // and pass `headSha` / `changedFiles` to the Files tab. The Overview
  // re-uses the same query — tanstack-query dedupes by key, so this is
  // a single network round-trip even though both components subscribe.
  const overviewOptions = queries.overviewOptions();
  const pr = useQuery(overviewOptions);

  // Owner request item 3: the header Merge CTA opens the same confirmation
  // sheet the Overview merge section pushes. GitHub carries the repo's default
  // merge method on its own route; a provider arm pushes the sheet under the
  // ref's own route (s6), which reads `getMergeState` for the restrictions.
  const openMerge = useCallback(() => {
    const data = pr.data;
    if (!data || !isValidHeadSha(data.headSha)) {
      return;
    }
    const method = defaultMergeMethodFor(data.repo);
    const expectedHeadSha = normalizeHeadSha(data.headSha);
    const href: Href =
      queries.ref.platform === 'github'
        ? {
            pathname: MERGE_PATH,
            params: {
              owner,
              repo,
              number: String(data.number),
              mode: 'merge',
              method,
              expectedHeadSha,
            },
          }
        : providerPrSheetHref(queries.ref, 'merge', { mode: 'merge', method, expectedHeadSha });
    router.push(href);
  }, [router, owner, repo, queries.ref, pr.data]);

  // Recents backfill. This is the ONLY writer that creates an entry: a
  // successful load upserts the real title with `lastResult: 'ok'`, which
  // also clears any previous `'failed'` marker. A never-authorized PR
  // (no successful load) never gets an entry.
  //
  // Every provider writes through the same triple — `providerPrTriple` splits
  // the ref's project path at its last separator, and `providerRefFromRecentPr`
  // folds it back — plus the platform and (GitLab) the instance hint, so the
  // collision-free `recentPrKey` keeps one row per provider and per instance,
  // and a row navigates back to the surface it was opened on.
  const recentIdentity = useMemo(() => {
    const triple = providerPrTriple(queries.ref);
    const instanceHint = queries.ref.platform === 'gitlab' ? queries.ref.instanceHint : undefined;
    return {
      owner: triple.owner,
      repo: triple.repo,
      number: triple.number,
      platform: queries.ref.platform,
      ...(instanceHint ? { instanceHint } : {}),
    };
  }, [queries.ref]);
  useEffect(() => {
    const data = pr.data;
    if (!data?.title) {
      return;
    }
    void upsertRecentPr({
      ...recentIdentity,
      title: data.title,
      lastOpenedAt: Date.now(),
      lastResult: 'ok',
    });
  }, [pr.data, recentIdentity]);

  // Mark an existing recents entry as failed exactly once per error. The
  // ref guards against re-writing on re-render; `markRecentPrFailed` is a
  // no-op when no entry exists, so a never-authorized PR stays out of
  // recents. A success (isError false) or a PR identity change resets the
  // guard so a later error marks the entry failed again.
  const markedFailedRef = useRef(false);
  useEffect(() => {
    if (!pr.isError) {
      markedFailedRef.current = false;
      return;
    }
    if (markedFailedRef.current) {
      return;
    }
    markedFailedRef.current = true;
    void markRecentPrFailed(recentIdentity);
  }, [pr.isError, recentIdentity]);

  // Share the provider's public URL via the native share sheet. The URL is
  // the provider's own: GitHub and Bitbucket name constant hosts, and a
  // GitLab link names the instance the server resolved for the loaded PR/MR,
  // so it is read off that answer. Share is disabled while there is no URL.
  const webUrl = providerPrWebUrl({
    ref: queries.ref,
    serverWebUrl: selectOverviewWebUrl(pr.data),
  });
  const sharePullRequest = useCallback(() => {
    if (!webUrl) {
      return;
    }
    const title = pr.data?.title;
    void Share.share({ message: title ? `${title}\n${webUrl}` : webUrl });
  }, [webUrl, pr.data?.title]);

  const handleRefresh = useCallback(() => {
    void (async () => {
      setRefreshing(true);
      try {
        const headSha = pr.data?.headSha;
        // The keys are read off fresh builder calls rather than off the
        // render-scope `overviewOptions`: a builder returns a new options
        // object (and a new key array) every call, so closing over one would
        // make this callback churn on every render for no behaviour change.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queries.overviewOptions().queryKey }),
          // Only invalidate checks when we know the head SHA; invalidating with
          // an empty ref would target a key that never matches the live query.
          ...(headSha
            ? [
                queryClient.invalidateQueries({
                  queryKey: queries.checksOptions(headSha, true).queryKey,
                }),
              ]
            : []),
        ]);
      } finally {
        setRefreshing(false);
      }
    })();
  }, [queryClient, queries, pr.data?.headSha]);

  const isMergeRequest = queries.platform === 'gitlab';
  // The header actions follow the body, not the query: `PrReviewOverview`
  // renders its error state for every failure except the two it keeps cached
  // data for, so a terminal read (not-found, permission, reconnect) leaves the
  // body showing "unavailable" even though an earlier read left `pr.data`
  // behind. Deriving `loadFailed` from the same classification keeps the
  // controls in step: a share, review or merge affordance that acts on the
  // request is inert — disabled, and dimmed by `Button`'s disabled cue — while
  // the body offers no request to act on, and before the first read answers.
  const failure = pr.isError ? resolvePrReviewQueryFailure(pr.error, pr.data !== undefined) : null;
  const loadFailed = failure?.loadFailed ?? false;
  const requestLoaded = !loadFailed && pr.data !== undefined;
  // A terminal overview read leaves Files and Discussion with nothing to show,
  // so show Overview immediately even before the reset effect below commits
  // the stored tab state.
  const activeTab: PrReviewTabId = loadFailed ? 'overview' : tab;
  useEffect(() => {
    if (!loadFailed) {
      return;
    }
    setTab(current => (current === 'overview' ? current : 'overview'));
  }, [loadFailed]);
  // Files and Discussion read from the request, so a failed load leaves them
  // with nothing to show. Overview owns that failure: it renders the
  // unavailable state and its recovery, and it stays selectable, so a reader
  // whose selected tab was Files keeps a way back to it.
  const tabSelectorDisabledTabs = loadFailed ? TABS_WITHOUT_A_REQUEST : NO_DISABLED_TABS;
  // The review-submit sheet is a route sibling on every provider (s6), so
  // the affordance is offered wherever its scope can actually be queried:
  // a Bitbucket PR without a selected organization waits at the boundary
  // instead of opening a sheet that cannot load.
  const canSubmitReview = queries.isReady && requestLoaded;
  // Share names the loaded request: a provider URL alone is not enough while
  // the body is still loading or has failed, because the sheet would offer a
  // link the screen cannot vouch for.
  const canShare = requestLoaded && webUrl !== null;
  // The header Merge affordance mirrors the Overview merge section's gate so
  // the two never disagree: GitHub reads the mergeability off the overview DTO
  // (a merged/closed PR is terminal, a blocked one keeps the section's
  // blocked-reasons panel), while a GitLab/Bitbucket arm normalizes `mergeable`
  // to null and offers the action for any open request — the sheet itself
  // reads the provider restrictions and refuses an unsafe merge.
  const canMerge =
    queries.isReady &&
    !loadFailed &&
    pr.data !== undefined &&
    isValidHeadSha(pr.data.headSha) &&
    (queries.ref.platform === 'github'
      ? getMergeabilityStatus(pr.data) === 'mergeable'
      : pr.data.state === 'open');

  let body: ReactNode = null;
  if (!queries.isReady) {
    // Non-retryable: Bitbucket Cloud review is organization-scoped and no
    // organization is selected. The shared organization boundary owns the
    // recovery states: it opens the context picker when memberships exist
    // and sends accounts with no organization to the web organizations page.
    body = <OrganizationBoundary icon={GitPullRequest} />;
  } else if (activeTab === 'overview') {
    body = (
      <>
        {partialMergeReason && !loadFailed ? (
          <PrMergePartialSuccessBanner reason={partialMergeReason} />
        ) : null}
        <PrReviewOverview
          owner={owner}
          repo={repo}
          number={number}
          isActive
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
        />
      </>
    );
  } else if (activeTab === 'files') {
    body = (
      <PrReviewFilesTab
        owner={owner}
        repo={repo}
        number={number}
        headSha={pr.data?.headSha ?? ''}
        changedFiles={pr.data?.counts.changedFiles ?? 0}
        onRequestOverview={() => {
          setTab('overview');
        }}
      />
    );
  } else {
    body = (
      <PrReviewDiscussionTab
        owner={owner}
        repo={repo}
        number={number}
        onRequestFiles={() => {
          setTab('files');
        }}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={
          isMergeRequest
            ? t('prReview.terms.mergeRequestNumber', { number })
            : t('prReview.screen.title', { number })
        }
        eyebrow={`${owner}/${repo}`}
        eyebrowNumberOfLines={1}
        titleNumberOfLines={1}
        showBackButton
        onBack={backToInbox}
        allowHeaderRightStacking={false}
        headerRight={
          <View className="flex-row items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              onPress={sharePullRequest}
              disabled={!canShare}
              accessibilityLabel={
                isMergeRequest
                  ? t('prReview.terms.shareMergeRequest')
                  : t('prReview.screen.shareA11y')
              }
            >
              <ShareIcon size={18} color={colors.foreground} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              onPress={openReviewSubmit}
              disabled={loadFailed || !canSubmitReview}
              accessibilityLabel={t('prReview.submit.submitReview')}
            >
              <Check size={18} color={colors.foreground} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              onPress={openMerge}
              disabled={!canMerge}
              accessibilityLabel={t('prReview.merge.mergeNow')}
            >
              <GitMerge size={18} color={colors.foreground} />
            </Button>
          </View>
        }
      />
      {queries.isReady ? (
        <View style={sideInsetStyle}>
          <View className="px-4 pb-2 pt-3">
            <PrReviewTabSelector
              activeTab={activeTab}
              onChange={setTab}
              discussionCount={requestLoaded ? pr.data.commentCount : undefined}
              disabledTabs={tabSelectorDisabledTabs}
            />
          </View>
        </View>
      ) : null}
      <ProviderPrWebUrlProvider value={webUrl}>{body}</ProviderPrWebUrlProvider>
    </View>
  );
}
