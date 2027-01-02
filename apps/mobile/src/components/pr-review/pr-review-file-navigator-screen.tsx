import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { ActivityIndicator } from '@/components/ui/activity-indicator';

import { CenteredState } from '@/components/centered-state';

import { PrDiffFileNavigator } from '@/components/pr-review/diff/pr-diff-file-navigator';
import { PrReviewReconnectNotice } from '@/components/pr-review/pr-review-reconnect-notice';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { classifyPrReviewQueryState } from '@/lib/pr-review/classify-pr-review-query-state';
import { useProviderPrQueries } from '@/lib/pr-review/provider-pr-queries';
import {
  isProviderRecoveryPlatform,
  useProviderPrScopeOrNull,
} from '@/lib/pr-review/provider-pr-ref';
import { PrReviewUnavailableActions } from '@/components/pr-review/pr-review-unavailable-actions';
import { useProviderPrSheetRoute } from '@/lib/pr-review/provider-pr-sheet-route';

type Params = {
  owner: string;
  repo: string;
  number: string;
  // Provider route shape (`[platform]/[...identity]/file-navigator`).
  platform?: string;
  identity?: string[] | string;
  instance?: string;
};

/**
 * File-navigator formSheet route. Fetches the PR overview for the head SHA
 * (the navigator keys viewed state + the diff list on it) and mounts the S6c
 * navigator content. Rendered inside the `[number]` layout's formSheet stack.
 *
 * Provider-agnostic (s5): the same sheet is a sibling of the provider route's
 * stack, where the identity comes from the published scope rather than from
 * `owner`/`repo`/`number` params. The GitHub params below stay the fallback
 * scope, so the GitHub route reaches the exact same query it did before.
 */
export function PrReviewFileNavigatorScreen() {
  const router = useRouter();
  const colors = useThemeColors();
  const { t } = useTranslation();
  // This header is inside a formSheet route: the sheet edge owns the top
  // clearance unless the sheet is the stack's first screen.
  const modalTopInset = useFormSheetHeaderTopInset();
  const params = useLocalSearchParams<Params>();
  // Shared sheet route resolution parses the provider identity segments and
  // validates every segment (and the number) once for every sheet, so a
  // malformed provider link is rejected here the same way it is in siblings.
  const route = useProviderPrSheetRoute(params);
  const { owner, repo, number, eyebrow, identityValid, scopeFallback } = route;
  const queries = useProviderPrQueries(scopeFallback);
  const pr = useQuery({
    ...queries.overviewOptions(),
    enabled: queries.isReady && identityValid,
  });

  const header = (
    <ScreenHeader
      title={t('prReview.fileNavigator.title')}
      eyebrow={eyebrow}
      modal
      modalTopInset={modalTopInset}
      onBack={() => {
        router.back();
      }}
    />
  );

  if (pr.data) {
    return (
      <PrDiffFileNavigator
        owner={owner}
        repo={repo}
        number={number}
        headSha={pr.data.headSha}
        changedFiles={pr.data.counts.changedFiles}
        onDismiss={() => {
          router.back();
        }}
        header={header}
      />
    );
  }

  return (
    <>
      <View collapsable={false}>{header}</View>
      {pr.isLoading ? (
        <CenteredState>
          <ActivityIndicator size="small" color={colors.mutedForeground} />
        </CenteredState>
      ) : (
        <NavigatorError
          error={pr.isError ? pr.error : null}
          onRetry={() => {
            void pr.refetch();
          }}
          isRetrying={pr.isFetching}
        />
      )}
    </>
  );
}

/**
 * The sheet's failure states, split the same way the Overview and Discussion
 * bodies split them: a permission denial is terminal and carries no retry. A
 * missing PR/MR is terminal only on GitHub — GitLab folds its connection
 * failures into the same NOT_FOUND, so provider scopes get the recovery row.
 * A broken connection gets the reconnect notice and only a transient failure
 * gets the plain retry CTA.
 */
function NavigatorError({
  error,
  onRetry,
  isRetrying,
}: Readonly<{ error: unknown; onRetry: () => void; isRetrying: boolean }>) {
  const { t } = useTranslation();
  const scope = useProviderPrScopeOrNull();
  const state = error === null ? null : classifyPrReviewQueryState(error);
  if (state?.kind === 'permission') {
    return <QueryError variant="permission" />;
  }
  if (state?.kind === 'not-found') {
    // GitLab folds its connection failures into the same NOT_FOUND a deleted
    // merge request produces, so provider scopes offer the read retry and the
    // connection check instead of a dead end (GitHub keeps the terminal copy).
    return (
      <QueryError
        variant="not-found"
        action={
          isProviderRecoveryPlatform(scope?.ref.platform) ? (
            <PrReviewUnavailableActions onRetry={onRetry} isRetrying={isRetrying} />
          ) : undefined
        }
      />
    );
  }
  if (state?.kind === 'reconnect') {
    return (
      <CenteredState contentContainerClassName={SCREEN_GUTTER_CLASS}>
        <PrReviewReconnectNotice />
      </CenteredState>
    );
  }
  if (state?.kind === 'offline') {
    // The read never reached the server: name the connection, not the backend.
    return <QueryError variant="offline" onRetry={onRetry} isRetrying={isRetrying} />;
  }
  return (
    <QueryError
      variant="server"
      title={
        state?.kind === 'service-unavailable'
          ? t('prReview.reviewServiceUnavailable')
          : t('prReview.fileNavigator.couldNotLoadFiles')
      }
      message={
        state?.kind === 'service-unavailable'
          ? t('prReview.reviewServiceUnavailableDescription')
          : undefined
      }
      onRetry={onRetry}
      isRetrying={isRetrying}
    />
  );
}
