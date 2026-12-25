import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';
import { Receipt } from '@/components/ui/icons';
import { memo, type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { useTabBarBottomPadding } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { keepZoneWithDate } from '@/lib/credits/expiry-zone';
import { formatDate, formatSignedPrefixedMoney } from '@/lib/format';
import {
  type CreditTransaction,
  isMoneyRole,
  useOrgBoundary,
  useOrgCreditTransactionsPage,
} from '@/lib/hooks/use-organization-queries';
import { useOrgDeepLinkSelection } from '@/lib/hooks/use-org-deep-link-selection';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useOrganization } from '@/lib/organization-context';
import { normalizeOrgQueryParam } from '@/lib/org-deep-link';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { trpcErrorVariant } from '@/lib/trpc-error';
import { cn, firstNonEmpty, parseTimestamp } from '@/lib/utils';

// The cards carry the page gutter themselves. FlashList v2 positions every
// cell absolutely and has no `gap` handling (2.3.2 ships zero `gap`
// references), so the inter-row gap rides on the measured item separator
// instead of a container `gap`. The former container `gap` also sat between the
// last row and the pagination footer; FlashList's separator only spans items,
// so that boundary carries the same gap as `pt-3` on the footer. The body's top
// pad sits on a header component: FlashList takes no class on its content
// container.
const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const CreditRowSeparator = () => <View className="h-3" />;

const CREDIT_CATEGORY_KEYS = {
  organization_custom: 'organization.creditActivity.category.organization_custom',
  parent_to_child_transfer_in: 'organization.creditActivity.category.parent_to_child_transfer_in',
  parent_to_child_transfer_out: 'organization.creditActivity.category.parent_to_child_transfer_out',
  'oss-sponsorship': 'organization.creditActivity.category.oss-sponsorship',
  'oss-monthly-reset': 'organization.creditActivity.category.oss-monthly-reset',
  'team-topup-bonus-2025': 'organization.creditActivity.category.team-topup-bonus-2025',
  accounting_adjustment: 'organization.creditActivity.category.accounting_adjustment',
  credits_expired: 'organization.creditActivity.category.credits_expired',
} satisfies Record<string, string>;

/** Looks up a possibly-unknown key in a literal dictionary without widening its type. */
function lookup<V>(dictionary: Readonly<Record<string, V>>, key: string): V | undefined {
  return (dictionary as Readonly<Record<string, V | undefined>>)[key];
}

function categoryLabel(category: string): string {
  const key = lookup(CREDIT_CATEGORY_KEYS, category);
  return key ? i18n.t(key) : category;
}

function CreditRowSkeleton() {
  return (
    <Card className="mx-4">
      <Skeleton className="h-4 w-40 rounded" />
      <Skeleton className="h-3 w-24 rounded" />
    </Card>
  );
}

const CreditRow = memo(function CreditRow({
  transaction,
}: Readonly<{ transaction: CreditTransaction }>) {
  const { t } = useTranslation();
  const amount = fromMicrodollars(transaction.amount_microdollars);
  const isPositive = amount >= 0;
  const title = firstNonEmpty(
    transaction.description,
    transaction.credit_category ? categoryLabel(transaction.credit_category) : undefined,
    t('organization.creditActivity.transactionFallback')
  );

  return (
    <Card className="mx-4">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="flex-1 text-sm font-medium text-foreground" numberOfLines={1}>
          {title}
        </Text>
        <Text className={cn('text-sm font-medium', isPositive ? 'text-good' : 'text-foreground')}>
          {/* The sign and the symbol are neutral characters, which a
              right-to-left paragraph may move behind the number; the isolate
              keeps the amount in its own left-to-right run. */}
          {isolateLtrBidiText(formatSignedPrefixedMoney(amount, i18n.language))}
        </Text>
      </View>
      <View className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Text variant="caption">
          {formatDate(parseTimestamp(transaction.created_at), i18n.language)}
        </Text>
        {transaction.expiry_date != null && (
          <Text variant="caption">
            {keepZoneWithDate(
              t('organization.creditActivity.expiresUtc', {
                date: formatDate(parseTimestamp(transaction.expiry_date), i18n.language, {
                  timeZone: 'UTC',
                }),
              })
            )}
          </Text>
        )}
      </View>
    </Card>
  );
});

export function OrganizationCreditActivityScreen() {
  const { t } = useTranslation();
  const { org: orgParamRaw } = useLocalSearchParams<{ org?: string | string[] }>();
  const orgParam = normalizeOrgQueryParam(orgParamRaw);

  const { organizationId: contextOrganizationId } = useOrganization();
  // When `org` is present, resolve role/membership against the param only — never
  // the pre-tap context selection — so wrong-org data cannot render.
  const {
    role,
    org,
    orgs,
    isLoading: orgsLoading,
    isResolving,
    isError,
  } = useOrgBoundary(orgParam);
  const hasBillingRole = isMoneyRole(role);

  // The param's organization becomes the selection once it resolves to a
  // membership, so the rest of the app follows the scope this link opened.
  const reconcile = useOrgDeepLinkSelection({
    orgParam,
    contextOrganizationId,
    orgs,
    isOrgListLoading: orgsLoading,
  });

  // Key transactions only on the reconcile query id — never the pre-tap context
  // org while a deep-link param is present and unvalidated/invalid.
  const {
    query,
    entries: transactions,
    hasMore,
    isRetentionLimited,
  } = useOrgCreditTransactionsPage(reconcile.queryOrganizationId, hasBillingRole);
  const paddingBottom = useTabBarBottomPadding();
  const queryClient = useQueryClient();
  // Refresh only page one of the retained credit pages and leave the sibling
  // organization queries untouched.
  useRouteForegroundRefresh([[['organizations', 'creditTransactionsPage']]], {
    onRefresh: () => reconcileFirstPage(queryClient, [['organizations', 'creditTransactionsPage']]),
  });

  // `CreditRow` is memoized at module scope, so the renderer keeps one identity
  // across data updates and only the changed rows re-render.
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<CreditTransaction>) => <CreditRow transaction={item} />,
    []
  );

  const showBoundary =
    isResolving ||
    reconcile.isResolving ||
    isError ||
    reconcile.queryOrganizationId == null ||
    org == null;

  if (showBoundary) {
    return (
      <OrganizationBoundary
        title={t('organization.creditActivity.title')}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={orgParam}
      />
    );
  }

  if (!hasBillingRole) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.creditActivity.title')}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organization.billing.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const isLoading = query.isPending;
  const hasLoadedPages = (query.data?.pages.length ?? 0) > 0;

  // A thrown NOT_FOUND/FORBIDDEN/UNAUTHORIZED can't be fixed by retrying — show
  // a permanent state with no Retry, even when pages were loaded before access
  // was revoked. Any other first-page error stays retryable.
  const errorCode = query.error?.data?.code;
  const isPermanentError =
    query.isError &&
    (errorCode === 'NOT_FOUND' || errorCode === 'FORBIDDEN' || errorCode === 'UNAUTHORIZED');
  const isFullScreenError = query.isError && (!hasLoadedPages || isPermanentError);

  // NOT_FOUND maps to the not-found state; FORBIDDEN/UNAUTHORIZED map to the
  // permission state, and a request that ran out its deadline keeps the
  // retryable slow-response state. Any other error stays the retryable neutral
  // state.
  const classified = trpcErrorVariant(query.error);
  const errorVariant: QueryErrorVariant =
    classified === 'not-found' || classified === 'permission' || classified === 'timeout'
      ? classified
      : 'neutral';

  // A later-page failure must keep the already-loaded rows and offer an inline
  // retry instead of replacing the list. Read `isFetchNextPageError`, not
  // `isError`: a failed background refetch of page 1 also raises `isError`,
  // and the inline Retry calls `fetchNextPage()`, which can never clear it.
  const isLaterPageError = query.isFetchNextPageError && !isPermanentError;

  let body: ReactNode = null;
  if (isLoading) {
    body = (
      <Animated.View exiting={FadeOut.duration(150)} className="gap-3 pt-3">
        <CreditRowSkeleton />
        <CreditRowSkeleton />
        <CreditRowSkeleton />
      </Animated.View>
    );
  } else if (isFullScreenError) {
    body = (
      <Animated.View entering={FadeIn.duration(200)} className="flex-1">
        <QueryError
          variant={errorVariant}
          onRetry={isPermanentError ? undefined : () => void query.refetch()}
          isRetrying={query.isFetching}
        />
      </Animated.View>
    );
  } else if (transactions.length === 0 && !hasMore && !isLaterPageError) {
    body = (
      <EmptyState
        icon={Receipt}
        title={t('organization.creditActivity.emptyTitle')}
        description={t('organization.creditActivity.emptyDescription')}
      />
    );
  } else {
    const footer = (
      // The former container gap also separated the last row from this footer
      // block, which the item separator does not cover.
      <View className="pt-3">
        {isRetentionLimited && !isLaterPageError && !hasMore && (
          <View className="items-center gap-3 px-4 py-4">
            <Text variant="caption" className="text-center">
              {t('organization.creditActivity.retentionLimit')}
            </Text>
          </View>
        )}
        {hasMore && !isLaterPageError && (
          <View className="items-center gap-3 px-4 py-4">
            <Text variant="caption" className="text-center">
              {t('organization.creditActivity.truncated')}
            </Text>
            <Button
              variant="outline"
              size="sm"
              onPress={() => void query.fetchNextPage()}
              loading={query.isFetchingNextPage}
              accessibilityLabel={t('common.loadMore')}
            >
              <Text>{t('common.loadMore')}</Text>
            </Button>
          </View>
        )}
        {isLaterPageError && (
          <View className="items-center gap-3 px-4 py-4">
            <Text variant="caption" className="text-center">
              {t('common.couldNotLoadMore')}
            </Text>
            <Button
              variant="outline"
              size="sm"
              className={STATE_ACTION_CLASS}
              onPress={() => void query.fetchNextPage()}
              loading={query.isFetchingNextPage}
              accessibilityLabel={t('common.retry')}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          </View>
        )}
        <View style={{ height: paddingBottom }} pointerEvents="none" />
      </View>
    );

    body = (
      <Animated.View entering={FadeIn.duration(200)} className="flex-1">
        <FlashList
          style={listStyle}
          data={transactions}
          keyExtractor={item => item.id}
          renderItem={renderItem}
          getItemType={() => 'transaction'}
          ItemSeparatorComponent={CreditRowSeparator}
          ListHeaderComponent={<ListTopPad />}
          ListEmptyComponent={
            <EmptyState
              placement="top"
              inset="gutter"
              icon={Receipt}
              title={t('organization.creditActivity.emptyTitle')}
              description={t('organization.creditActivity.emptyDescription')}
            />
          }
          ListFooterComponent={footer}
        />
      </Animated.View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.creditActivity.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      {body}
    </View>
  );
}
