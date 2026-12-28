/* eslint-disable max-lines -- option memoization, stable callbacks, and both repository layouts stay together so row identity reads in one place */
import {
  DEFAULT_SECURITY_FINDING_FILTERS,
  OUTCOME_FILTERS,
  type SecurityFindingFilters,
  type SecurityFindingSortBy,
  type SecurityFindingStatusFilter,
  type SecurityOutcomeFilter,
  type SecuritySeverityFilter,
  selectSecurityFindingOutcome,
  selectSecurityFindingStatus,
  SEVERITY_FILTERS,
  SORT_OPTIONS,
  STATUS_FILTERS,
} from '@kilocode/app-shared/security-agent';
import { FlashList } from '@shopify/flash-list';
import { memo, useCallback, useMemo } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useLatestRef } from '@/components/agents/use-latest-ref';
import { SECURITY_FINDING_STATUS_LABEL_KEYS } from '@/components/security-agent/finding-label-keys';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RotateCcw } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';

const STATUS_LABEL_KEYS = {
  ...SECURITY_FINDING_STATUS_LABEL_KEYS,
  all: 'common.all',
  ignored: 'securityAgent.filter.statusIgnored',
  closed: 'common.closed',
} as const satisfies Record<SecurityFindingStatusFilter, string>;

const STATUS_OPTIONS = STATUS_FILTERS.map(value => ({ value, labelKey: STATUS_LABEL_KEYS[value] }));

const SEVERITY_LABEL_KEYS = {
  all: 'common.all',
  critical: 'common.critical',
  high: 'securityAgent.filter.severityHigh',
  medium: 'securityAgent.filter.severityMedium',
  low: 'securityAgent.filter.severityLow',
} as const satisfies Record<SecuritySeverityFilter, string>;

const SEVERITY_OPTIONS = SEVERITY_FILTERS.map(value => ({
  value,
  labelKey: SEVERITY_LABEL_KEYS[value],
}));

const OUTCOME_LABEL_KEYS = {
  all: 'common.all',
  not_analyzed: 'securityAgent.analysisState.notAnalyzed',
  analyzing: 'securityAgent.analysisState.analyzing',
  failed: 'securityAgent.analysisState.failed',
  exploitable: 'securityAgent.analysis.exploitable',
  not_exploitable: 'securityAgent.dashboard.notExploitable',
  safe_to_dismiss: 'securityAgent.analysisState.safeToDismiss',
  needs_review: 'securityAgent.analysisState.unknown',
  triage_complete: 'securityAgent.filter.outcomeTriageComplete',
  fixed: 'securityAgent.filter.fixed',
  dismissed: 'common.dismissed',
} as const satisfies Record<SecurityOutcomeFilter, string>;

const OUTCOME_OPTIONS = OUTCOME_FILTERS.map(value => ({
  value,
  labelKey: OUTCOME_LABEL_KEYS[value],
}));

const SORT_LABEL_KEYS = {
  severity_desc: 'securityAgent.filter.sortSeverityDesc',
  severity_asc: 'securityAgent.filter.sortSeverityAsc',
  sla_due_at_asc: 'securityAgent.filter.sortSlaDue',
} as const satisfies Record<SecurityFindingSortBy, string>;

const SORT_OPTIONS_MAPPED = SORT_OPTIONS.map(value => ({
  value,
  labelKey: SORT_LABEL_KEYS[value],
}));

const SLA_STATUS_OPTIONS = [
  { value: false, labelKey: 'common.all' },
  { value: true, labelKey: 'securityAgent.filter.overdueOnly' },
] as const satisfies readonly { value: boolean; labelKey: string }[];

/** Repository lists up to this length stay in a natural-height group. */
const INLINE_REPOSITORY_LIMIT = 12;
// Each ChoiceRow renders RowFrame at min-h-[48px] and non-last RowGroupItem
// cells add a 0.5pt separator, so a row occupies up to 49pt. Sizing the
// viewport at 49pt keeps all REPOSITORY_VISIBLE_ROWS fully visible.
const REPOSITORY_ROW_HEIGHT = 49;
const REPOSITORY_VISIBLE_ROWS = 8;
const ALL_REPOSITORIES_OPTION_KEY = 'all-repositories';
const REPOSITORY_OPTION_KEY_PREFIX = 'repository:';

type FindingRepositoryOption = {
  fullName: string;
};

type FilterOption<T> = {
  value: T;
  label: string;
};

type RepositoryFilterOption = FilterOption<string | null>;

type RepositoryFilterRenderInfo = {
  item: RepositoryFilterOption | undefined;
  index: number;
};

type FindingFilterModalProps = {
  filters: SecurityFindingFilters;
  repositories: FindingRepositoryOption[];
  onChange: (filters: SecurityFindingFilters) => void;
};

/** Keys stay disjoint for `null` (All repositories), string names and misses. */
function repositoryOptionKey(option: RepositoryFilterOption | undefined, index = -1): string {
  if (option === undefined) {
    return `missing-repository:${String(index)}`;
  }
  return option.value === null
    ? ALL_REPOSITORIES_OPTION_KEY
    : `${REPOSITORY_OPTION_KEY_PREFIX}${option.value}`;
}

function FilterOptionRowComponent<T>({
  value,
  label,
  selected,
  onSelect,
}: Readonly<{
  value: T;
  label: string;
  selected: boolean;
  onSelect: (value: T) => void;
}>) {
  return (
    <ChoiceRow
      // The name is passed explicitly because the one-line label is the
      // row's own content: a repository full name is a long unbreakable
      // token that would otherwise wrap and change the row's height.
      accessibleName={label}
      selected={selected}
      onPress={() => {
        onSelect(value);
      }}
    >
      <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
        {label}
      </Text>
    </ChoiceRow>
  );
}

const FilterOptionRow = memo(FilterOptionRowComponent) as typeof FilterOptionRowComponent;

function FilterSectionComponent<T>({
  title,
  description,
  options,
  selected,
  onSelect,
}: Readonly<{
  title: string;
  /** Explains a section whose option list is shorter than the reader expects. */
  description?: string;
  options: readonly FilterOption<T>[];
  selected: T;
  onSelect: (value: T) => void;
}>) {
  return (
    <Section label={title}>
      {description === undefined ? null : (
        <Text variant="muted" className="text-xs">
          {description}
        </Text>
      )}
      <RadioGroup label={title}>
        <RowGroup>
          {options.map(option => (
            <FilterOptionRow
              key={String(option.value)}
              value={option.value}
              label={option.label}
              selected={option.value === selected}
              onSelect={onSelect}
            />
          ))}
        </RowGroup>
      </RadioGroup>
    </Section>
  );
}

const FilterSection = memo(FilterSectionComponent) as typeof FilterSectionComponent;

const RepositoryFilterSection = memo(function RepositoryFilterSection({
  title,
  description,
  options,
  selected,
  onSelect,
}: Readonly<{
  title: string;
  description?: string;
  options: readonly RepositoryFilterOption[];
  selected: string | null;
  onSelect: (value: string | null) => void;
}>) {
  const descriptionNode =
    description === undefined ? null : (
      <Text variant="muted" className="text-xs">
        {description}
      </Text>
    );

  const listHeight = REPOSITORY_ROW_HEIGHT * Math.min(options.length, REPOSITORY_VISIBLE_ROWS);
  const listStyle = useMemo(() => ({ flex: 0, height: listHeight }), [listHeight]);

  if (options.length <= INLINE_REPOSITORY_LIMIT) {
    return (
      <Section label={title}>
        {descriptionNode}
        <RadioGroup label={title}>
          <RowGroup>
            {options.map(option => (
              <FilterOptionRow
                key={repositoryOptionKey(option)}
                value={option.value}
                label={option.label}
                selected={option.value === selected}
                onSelect={onSelect}
              />
            ))}
          </RowGroup>
        </RadioGroup>
      </Section>
    );
  }

  return (
    <Section label={title}>
      {descriptionNode}
      <RadioGroup label={title}>
        <FlashList
          nestedScrollEnabled
          style={listStyle}
          data={options}
          extraData={selected}
          keyExtractor={repositoryOptionKey}
          renderItem={({ item, index }: RepositoryFilterRenderInfo) => {
            // FlashList can call renderItem with a stale index past the end of
            // the rows when the repository options shrink while the sheet is open.
            if (item === undefined) {
              return null;
            }
            return (
              <RowGroupItem
                position={rowGroupPosition({
                  first: index === 0,
                  last: index === options.length - 1,
                })}
              >
                <FilterOptionRow
                  value={item.value}
                  label={item.label}
                  selected={item.value === selected}
                  onSelect={onSelect}
                />
              </RowGroupItem>
            );
          }}
        />
      </RadioGroup>
    </Section>
  );
});

export function FindingFilterModal({
  filters,
  repositories,
  onChange,
}: Readonly<FindingFilterModalProps>) {
  const { t } = useTranslation();
  const filtersRef = useLatestRef(filters);
  const onChangeRef = useLatestRef(onChange);

  const statusOptions = useMemo(
    () => STATUS_OPTIONS.map(({ value, labelKey }) => ({ value, label: t(labelKey) })),
    [t]
  );
  const severityOptions = useMemo(
    () => SEVERITY_OPTIONS.map(({ value, labelKey }) => ({ value, label: t(labelKey) })),
    [t]
  );
  const outcomeOptions = useMemo(
    () => OUTCOME_OPTIONS.map(({ value, labelKey }) => ({ value, label: t(labelKey) })),
    [t]
  );
  const sortOptions = useMemo(
    () => SORT_OPTIONS_MAPPED.map(({ value, labelKey }) => ({ value, label: t(labelKey) })),
    [t]
  );
  const slaStatusOptions = useMemo(
    () => SLA_STATUS_OPTIONS.map(({ value, labelKey }) => ({ value, label: t(labelKey) })),
    [t]
  );
  const repoOptions = useMemo<RepositoryFilterOption[]>(
    () => [
      { value: null, label: t('common.allRepositories') },
      ...repositories.map(repo => ({ value: repo.fullName, label: repo.fullName })),
    ],
    [repositories, t]
  );

  const resetFilters = useCallback(() => {
    onChangeRef.current(DEFAULT_SECURITY_FINDING_FILTERS);
  }, [onChangeRef]);

  const selectRepository = useCallback(
    (repoFullName: string | null) => {
      onChangeRef.current({ ...filtersRef.current, repoFullName });
    },
    [filtersRef, onChangeRef]
  );

  const selectStatus = useCallback(
    (status: SecurityFindingStatusFilter) => {
      onChangeRef.current(selectSecurityFindingStatus(filtersRef.current, status));
    },
    [filtersRef, onChangeRef]
  );

  const selectSeverity = useCallback(
    (severity: SecuritySeverityFilter) => {
      onChangeRef.current({ ...filtersRef.current, severity });
    },
    [filtersRef, onChangeRef]
  );

  const selectOutcome = useCallback(
    (outcome: SecurityOutcomeFilter) => {
      onChangeRef.current(selectSecurityFindingOutcome(filtersRef.current, outcome));
    },
    [filtersRef, onChangeRef]
  );

  const selectOverdue = useCallback(
    (overdue: boolean) => {
      onChangeRef.current({ ...filtersRef.current, overdue: overdue ? true : undefined });
    },
    [filtersRef, onChangeRef]
  );

  const selectSortBy = useCallback(
    (sortBy: SecurityFindingSortBy) => {
      onChangeRef.current({ ...filtersRef.current, sortBy });
    },
    [filtersRef, onChangeRef]
  );

  return (
    <View className="gap-6 bg-background px-4 pb-8 pt-3">
      {/* Reset is the sheet's first row, not loose text above the sections: it
          starts on the gutter like every section label below it and takes the
          row's own height and target instead of a hand-sized line. */}
      <RowGroup>
        <ConfigureRow
          icon={RotateCcw}
          title={t('securityAgent.filter.reset')}
          // Reset applies the default filters in place: no destination, so
          // no chevron.
          variant="action"
          onPress={resetFilters}
        />
      </RowGroup>
      <View className="gap-6">
        <RepositoryFilterSection
          title={t('common.repository')}
          // A successful read with nothing in scope leaves only the "All
          // repositories" row, which reads the same as a list that silently
          // failed. The note says why the one option is the whole set.
          description={
            repositories.length === 0 ? t('securityAgent.filter.noRepositories') : undefined
          }
          options={repoOptions}
          selected={filters.repoFullName}
          onSelect={selectRepository}
        />
        <FilterSection
          title={t('common.status')}
          options={statusOptions}
          selected={filters.status}
          onSelect={selectStatus}
        />
        <FilterSection
          title={t('securityAgent.filter.severity')}
          options={severityOptions}
          selected={filters.severity}
          onSelect={selectSeverity}
        />
        <FilterSection
          title={t('securityAgent.filter.outcome')}
          options={outcomeOptions}
          selected={filters.outcome}
          onSelect={selectOutcome}
        />
        <FilterSection
          title={t('securityAgent.filter.slaStatus')}
          options={slaStatusOptions}
          selected={Boolean(filters.overdue)}
          onSelect={selectOverdue}
        />
        <FilterSection
          title={t('securityAgent.filter.sortBy')}
          options={sortOptions}
          selected={filters.sortBy}
          onSelect={selectSortBy}
        />
      </View>
    </View>
  );
}
