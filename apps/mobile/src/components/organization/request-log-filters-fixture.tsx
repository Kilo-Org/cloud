/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { X } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import {
  activeOrgRequestLogFilters,
  AUTO_MODEL_OPTIONS,
  buildOrgRequestLogMemberOptions,
  EMPTY_ORG_REQUEST_LOG_FILTERS,
  ORG_REQUEST_LOG_FILTER_FIELD_LABEL_KEYS,
  orgRequestLogFilterOptionLabelKey,
  type OrgRequestLogFilters,
  type OrgRequestLogMember,
  removeOrgRequestLogFilter,
} from './request-log-filters';
import {
  RequestLogFiltersSheetView,
  type RequestLogMembersState,
} from './request-log-filters-sheet';

const STATES = [
  'filtered',
  'sheet-main',
  'sheet-member-loading',
  'sheet-member-happy',
  'sheet-member-empty',
  'sheet-member-error',
  'sheet-subtask',
] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_MEMBERS: readonly OrgRequestLogMember[] = [
  { id: 'member-2', status: 'active', name: 'Ada Lovelace', email: 'ada@example.com' },
  { id: 'member-1', status: 'active', name: '', email: 'grace@example.com' },
  { id: 'member-3', status: 'invited', name: 'Invited User', email: 'invited@example.com' },
];

const FILTERED: OrgRequestLogFilters = {
  userId: 'member-2',
  modelPrefix: 'anthropic/',
  projectId: 'proj-fixture',
  autoModel: AUTO_MODEL_OPTIONS[0].value,
  taskType: 'implementation',
  subtask: 'feature_development',
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'filtered';
}

function initialSubviewFor(state: FixtureState): 'main' | 'member' | 'subtask' {
  if (state.startsWith('sheet-member-')) {
    return 'member';
  }
  if (state === 'sheet-subtask') {
    return 'subtask';
  }
  return 'main';
}

function membersFor(state: FixtureState): RequestLogMembersState {
  if (state === 'sheet-member-loading') {
    return { kind: 'loading' };
  }
  if (state === 'sheet-member-empty') {
    return { kind: 'ready', members: [] };
  }
  if (state === 'sheet-member-error') {
    return {
      kind: 'error',
      failure: 'retryable',
      isRetrying: false,
      onRetry: () => undefined,
    };
  }
  return { kind: 'ready', members: FIXTURE_MEMBERS };
}

/** Development-only renderer for the organization request-log filter states. */
export function OrgRequestLogFiltersFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const active = normalizeState(state);
  const [filters, setFilters] = useState<OrgRequestLogFilters>(() =>
    active === 'filtered' ? FILTERED : EMPTY_ORG_REQUEST_LOG_FILTERS
  );
  const [sheetOpen, setSheetOpen] = useState(active !== 'filtered');
  const activeFilters = activeOrgRequestLogFilters(filters);
  const memberOptions = buildOrgRequestLogMemberOptions(FIXTURE_MEMBERS, filters.userId);

  const chipLabel = (field: (typeof activeFilters)[number]['field'], value: string): string => {
    const fieldLabel = t(ORG_REQUEST_LOG_FILTER_FIELD_LABEL_KEYS[field]);
    let valueLabel = value;
    if (field === 'userId') {
      valueLabel = memberOptions.find(option => option.value === value)?.label ?? value;
    } else {
      const labelKey = orgRequestLogFilterOptionLabelKey(field, value);
      if (labelKey !== null) {
        valueLabel = t(labelKey);
      } else if (field === 'modelPrefix' || field === 'projectId') {
        valueLabel = isolateLtrBidiText(value);
      }
    }
    return `${fieldLabel}: ${valueLabel}`;
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.requestLogs')} />
      <View className={SCREEN_BODY_CLASS}>
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onPress={() => {
            setSheetOpen(true);
          }}
        >
          <Text>
            {activeFilters.length > 0
              ? t('organization.requestLogs.filters.openWithCount', {
                  filterCount: activeFilters.length,
                })
              : t('organization.requestLogs.filters.open')}
          </Text>
        </Button>
        {activeFilters.length > 0 ? (
          <View
            className="flex-row flex-wrap items-center gap-2"
            accessibilityLabel={t('usage.filters.activeFilters')}
          >
            {activeFilters.map(filter => (
              <Button
                key={filter.field}
                variant="secondary"
                size="sm"
                accessibilityLabel={t('usage.filters.removeFilter', {
                  filter: chipLabel(filter.field, filter.value),
                })}
                onPress={() => {
                  setFilters(current => removeOrgRequestLogFilter(current, filter.field));
                }}
              >
                <Text numberOfLines={1}>{chipLabel(filter.field, filter.value)}</Text>
                <X size={14} color={colors.secondaryForeground} />
              </Button>
            ))}
          </View>
        ) : null}
      </View>
      <RequestLogFiltersSheetView
        visible={sheetOpen}
        onClose={() => {
          setSheetOpen(false);
        }}
        filters={filters}
        onApply={setFilters}
        members={membersFor(active)}
        initialSubview={initialSubviewFor(active)}
      />
    </View>
  );
}
