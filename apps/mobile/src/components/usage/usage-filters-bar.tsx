import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Plus, X } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { type UsageScope } from '@/lib/hooks/use-usage-analytics';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import {
  type ActiveUsageFilter,
  activeUsageFilters,
  buildUsageUserLabelMap,
  usageDimensionLabelKey,
  type UsageFilters,
  usageFilterValueLabel,
} from './usage-filters';
import { projectDisplayLabels } from './usage-project-labels';

type UsageFiltersBarProps = {
  scope: UsageScope;
  filters: UsageFilters;
  onOpenSheet: () => void;
  onRemoveFilter: (filter: ActiveUsageFilter) => void;
  onClearAll: () => void;
};

type UsageActiveFiltersProps = {
  active: readonly ActiveUsageFilter[];
  labelForValue: (value: string) => string;
  onRemoveFilter: (filter: ActiveUsageFilter) => void;
  onClearAll: () => void;
  leading?: ReactNode;
};

/** The clear-all action and active include/exclude chips, shared by both usage screens. */
export function UsageActiveFilters({
  active,
  labelForValue,
  onRemoveFilter,
  onClearAll,
  leading,
}: Readonly<UsageActiveFiltersProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const unattributedLabel = t('usage.unattributedProject');
  const projectValues = useMemo(
    () => [
      ...new Set(
        active.filter(filter => filter.dimension === 'project').map(filter => filter.value)
      ),
    ],
    [active]
  );
  const projectLabels = useMemo(
    () => projectDisplayLabels(projectValues, unattributedLabel),
    [projectValues, unattributedLabel]
  );
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap items-center gap-2">
        {leading}
        {active.length > 0 ? (
          <Button variant="ghost" size="sm" onPress={onClearAll} testID="usage-clear-filters">
            <Text>{t('common.clearFilters')}</Text>
          </Button>
        ) : null}
      </View>
      {active.length > 0 ? (
        <View
          className="flex-row flex-wrap items-center gap-2"
          accessibilityLabel={t('usage.filters.activeFilters')}
        >
          {active.map(filter => {
            const dimension = t(usageDimensionLabelKey(filter.dimension));
            const value =
              filter.dimension === 'project'
                ? (projectLabels.get(filter.value) ?? filter.value)
                : usageFilterValueLabel(filter.dimension, filter.value, labelForValue);
            const label =
              filter.direction === 'include'
                ? t('usage.filters.chipInclude', { dimension, value })
                : t('usage.filters.chipExclude', { dimension, value });
            const exclude = filter.direction === 'exclude';
            return (
              <Button
                key={`${filter.dimension}-${filter.direction}-${filter.value}`}
                variant={exclude ? 'outline-destructive' : 'secondary'}
                size="sm"
                accessibilityLabel={t('usage.filters.removeFilter', { filter: label })}
                testID={`usage-filter-chip-${filter.dimension}-${filter.direction}-${filter.value}`}
                onPress={() => {
                  onRemoveFilter(filter);
                }}
              >
                <Text numberOfLines={1}>{label}</Text>
                <X size={14} color={exclude ? colors.destructive : colors.secondaryForeground} />
              </Button>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

type UsageFiltersBarViewProps = {
  active: readonly ActiveUsageFilter[];
  labelForValue: (value: string) => string;
  onOpenSheet: () => void;
  onRemoveFilter: (filter: ActiveUsageFilter) => void;
  onClearAll: () => void;
};

function UsageFiltersBarView({
  active,
  labelForValue,
  onOpenSheet,
  onRemoveFilter,
  onClearAll,
}: Readonly<UsageFiltersBarViewProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <UsageActiveFilters
      active={active}
      labelForValue={labelForValue}
      onRemoveFilter={onRemoveFilter}
      onClearAll={onClearAll}
      leading={
        <Button
          variant="outline"
          size="sm"
          onPress={onOpenSheet}
          testID="usage-open-filters"
          accessibilityLabel={t('usage.filters.open')}
        >
          <Plus size={16} color={colors.foreground} />
          <Text>{t('usage.filters.open')}</Text>
        </Button>
      }
    />
  );
}

function ResolvedUserFiltersBar(props: Readonly<UsageFiltersBarProps>) {
  const active = useMemo(() => activeUsageFilters(props.filters), [props.filters]);
  const organizationId =
    props.scope.kind === 'organization' && props.scope.orgWide ? props.scope.organizationId : null;
  const orgWithMembers = useOrgWithMembers(organizationId);
  const labels = useMemo(
    () => buildUsageUserLabelMap(orgWithMembers.data?.members),
    [orgWithMembers.data]
  );
  return (
    <UsageFiltersBarView
      active={active}
      labelForValue={value => labels.get(value) ?? value}
      onOpenSheet={props.onOpenSheet}
      onRemoveFilter={props.onRemoveFilter}
      onClearAll={props.onClearAll}
    />
  );
}

/**
 * The usage screen's filter entry, active include/exclude chips and clear-all
 * control. Organization-wide user chips resolve member ids through
 * `organizations.withMembers`, falling back to the raw id while unresolved.
 */
export function UsageFiltersBar(props: Readonly<UsageFiltersBarProps>) {
  const active = activeUsageFilters(props.filters);
  const hasUserFilter =
    active.some(filter => filter.dimension === 'user') &&
    props.scope.kind === 'organization' &&
    props.scope.orgWide;
  if (hasUserFilter) {
    return <ResolvedUserFiltersBar {...props} />;
  }
  return (
    <UsageFiltersBarView
      active={active}
      labelForValue={value => value}
      onOpenSheet={props.onOpenSheet}
      onRemoveFilter={props.onRemoveFilter}
      onClearAll={props.onClearAll}
    />
  );
}
