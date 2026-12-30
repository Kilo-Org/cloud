import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Cpu } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import {
  type ComputeCharges,
  type ComputeChargesGroupBy,
  useComputeCharges,
} from '@/lib/hooks/use-compute-charges';
import { type UsageRange } from '@/lib/hooks/usage-window';

import { ComputeChargesList } from './compute-charges-list';
import { selectUsageErrorView } from './usage-error-view';
import { usageScopeKey } from './usage-filters';
import { type SingleOrganizationUsageScope, type UsageScope } from './usage-scope';

const GROUP_OPTIONS = [
  { value: 'day', labelKey: 'usage.compute.byDay' },
  { value: 'session', labelKey: 'usage.compute.bySession' },
] as const;

const SKELETON_ROWS = [0, 1, 2, 3, 4];

type ComputeChargesViewProps = Readonly<{
  scope: UsageScope;
  data: ComputeCharges | undefined;
  error: unknown;
  isFetching: boolean;
  groupBy: ComputeChargesGroupBy;
  page: number;
  onGroupByChange: (value: ComputeChargesGroupBy) => void;
  onPrevious: () => void;
  onNext: () => void;
  onRetry: () => void;
  scrollResetKey?: string;
}>;

/**
 * The compute charges body for one scope and window. It is read-only: rows
 * show the charged compute, its duration and rate, and the amount, with no
 * purchase or checkout surface. The connected section owns the query and the
 * page state; the fixture renders this view with fixed answers for each state.
 */
export function ComputeChargesView({
  scope,
  data,
  error,
  isFetching,
  groupBy,
  page,
  onGroupByChange,
  onPrevious,
  onNext,
  onRetry,
  scrollResetKey,
}: ComputeChargesViewProps) {
  const { t } = useTranslation();
  const groupOptions = GROUP_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const personalPayer = scope.kind === 'personal' && scope.organizationId === undefined;
  const showMember = !personalPayer;
  const payer = personalPayer ? t('usage.compute.payerPersonal') : t('common.organization');
  const listScrollResetKey = scrollResetKey ?? `${page}:${groupBy}:${usageScopeKey(scope)}`;
  // A retryable background refetch failure keeps the rows already on screen;
  // a terminal one (the resource is gone or access ended) replaces them.
  const selectedError = error === null ? null : selectUsageErrorView(error);
  const errorView =
    selectedError !== null && (data === undefined || !selectedError.showRetry)
      ? selectedError
      : null;
  const loading = errorView === null && data === undefined;
  const empty = data?.rows.length === 0;
  // Pagination belongs to a loaded list: an error or an empty first page has
  // no rows to page through, while a later page stays reachable after a
  // refresh empties it.
  const showPagination = errorView === null && data !== undefined && (!empty || page > 0);

  let body: ReactNode = null;
  if (errorView !== null) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isFetching}
        placement="top"
      />
    );
  } else if (loading) {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton
            key={row}
            subtitle
            lines={groupBy === 'session' || showMember ? 3 : 2}
            rowFrame
          />
        ))}
      </RowGroup>
    );
  } else if (empty) {
    body = <EmptyState icon={Cpu} title={t('usage.compute.emptyTitle')} placement="top" />;
  } else if (data !== undefined) {
    body = (
      <ComputeChargesList
        rows={data.rows}
        groupBy={groupBy}
        showMember={showMember}
        scrollResetKey={listScrollResetKey}
      />
    );
  }

  return (
    <View className="gap-3">
      <View className="gap-2">
        <SegmentedControl
          options={groupOptions}
          value={groupBy}
          onChange={onGroupByChange}
          accessibilityLabel={t('usage.compute.groupPicker')}
        />
        <Text variant="caption">{t('usage.compute.payerNotice', { payer })}</Text>
        {errorView === null && data?.truncated === true && (
          <Text variant="caption">{t('usage.compute.truncated')}</Text>
        )}
      </View>

      {body}

      {showPagination && (
        <View className="flex-row items-center justify-between gap-3">
          <Text variant="caption">{t('usage.compute.page', { page: page + 1 })}</Text>
          <View className="flex-row gap-2">
            <Button
              size="sm"
              variant="outline"
              testID="compute-charges-previous"
              disabled={page === 0 || isFetching}
              onPress={onPrevious}
            >
              <Text>{t('usage.compute.previous')}</Text>
            </Button>
            <Button
              size="sm"
              variant="outline"
              testID="compute-charges-next"
              disabled={!data.hasMore || isFetching}
              onPress={onNext}
            >
              <Text>{t('usage.compute.next')}</Text>
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}

function AllOrganizationsComputeNotice() {
  const { t } = useTranslation();
  return (
    <Card>
      <Text variant="muted">{t('usage.compute.selectOneOrg')}</Text>
    </Card>
  );
}

function ComputeChargesConnected({
  scope,
  range,
}: Readonly<{ scope: SingleOrganizationUsageScope; range: UsageRange }>) {
  const [groupBy, setGroupBy] = useState<ComputeChargesGroupBy>('day');
  const resetKey = `${range}:${groupBy}:${usageScopeKey(scope)}`;
  const [pageState, setPageState] = useState(() => ({ key: resetKey, page: 0 }));
  if (pageState.key !== resetKey) {
    setPageState({ key: resetKey, page: 0 });
  }
  const page = pageState.key === resetKey ? pageState.page : 0;
  const charges = useComputeCharges({ scope, range, groupBy, page });

  const setPage = (next: number) => {
    setPageState({ key: resetKey, page: next });
  };
  const handleRetry = () => {
    charges.refetch();
  };

  return (
    <ComputeChargesView
      scope={scope}
      data={charges.data}
      error={charges.error}
      isFetching={charges.isFetching}
      groupBy={groupBy}
      page={page}
      onGroupByChange={setGroupBy}
      onPrevious={() => {
        setPage(Math.max(0, page - 1));
      }}
      onNext={() => {
        setPage(page + 1);
      }}
      onRetry={handleRetry}
      scrollResetKey={`${range}:${groupBy}:${usageScopeKey(scope)}:${page}`}
    />
  );
}

/**
 * The compute charges tab's connected body. A page belongs to the window,
 * grouping and scope that produced it, so changing any of those resets the
 * page to zero synchronously before the next query asks for it. The
 * all-organizations aggregate has no single organization to inspect and shows
 * the select-one-organization notice without reading compute charges.
 */
export function ComputeChargesSection({
  scope,
  range,
}: Readonly<{ scope: UsageScope; range: UsageRange }>) {
  if (scope.kind === 'all-organizations') {
    return <AllOrganizationsComputeNotice />;
  }
  return <ComputeChargesConnected scope={scope} range={range} />;
}
