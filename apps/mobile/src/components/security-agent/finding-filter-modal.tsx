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
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RotateCcw } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';

const STATUS_LABEL_KEYS = {
  all: 'common.all',
  open: 'securityAgent.filter.statusOpen',
  fixed: 'securityAgent.filter.fixed',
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

type FindingRepositoryOption = {
  fullName: string;
};

type FindingFilterModalProps = {
  filters: SecurityFindingFilters;
  repositories: FindingRepositoryOption[];
  onChange: (filters: SecurityFindingFilters) => void;
};

function FilterSection<T>({
  title,
  description,
  options,
  selected,
  onSelect,
}: Readonly<{
  title: string;
  /** Explains a section whose option list is shorter than the reader expects. */
  description?: string;
  options: { value: T; label: string }[];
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
            <ChoiceRow
              key={String(option.value)}
              // The name is passed explicitly because the one-line label is the
              // row's own content: a repository full name is a long unbreakable
              // token that would otherwise wrap and change the row's height.
              accessibleName={option.label}
              selected={option.value === selected}
              onPress={() => {
                onSelect(option.value);
              }}
            >
              <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                {option.label}
              </Text>
            </ChoiceRow>
          ))}
        </RowGroup>
      </RadioGroup>
    </Section>
  );
}

export function FindingFilterModal({
  filters,
  repositories,
  onChange,
}: Readonly<FindingFilterModalProps>) {
  const { t } = useTranslation();
  const statusOptions = STATUS_OPTIONS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const severityOptions = SEVERITY_OPTIONS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const outcomeOptions = OUTCOME_OPTIONS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const sortOptions = SORT_OPTIONS_MAPPED.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const slaStatusOptions = SLA_STATUS_OPTIONS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));
  const repoOptions: { value: string | null; label: string }[] = [
    { value: null, label: t('common.allRepositories') },
    ...repositories.map(repo => ({ value: repo.fullName, label: repo.fullName })),
  ];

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
          onPress={() => {
            onChange(DEFAULT_SECURITY_FINDING_FILTERS);
          }}
        />
      </RowGroup>
      <View className="gap-6">
        <FilterSection
          title={t('common.repository')}
          // A successful read with nothing in scope leaves only the "All
          // repositories" row, which reads the same as a list that silently
          // failed. The note says why the one option is the whole set.
          description={
            repositories.length === 0 ? t('securityAgent.filter.noRepositories') : undefined
          }
          options={repoOptions}
          selected={filters.repoFullName}
          onSelect={repoFullName => {
            onChange({ ...filters, repoFullName });
          }}
        />
        <FilterSection
          title={t('common.status')}
          options={statusOptions}
          selected={filters.status}
          onSelect={status => {
            onChange(selectSecurityFindingStatus(filters, status));
          }}
        />
        <FilterSection
          title={t('securityAgent.filter.severity')}
          options={severityOptions}
          selected={filters.severity}
          onSelect={severity => {
            onChange({ ...filters, severity });
          }}
        />
        <FilterSection
          title={t('securityAgent.filter.outcome')}
          options={outcomeOptions}
          selected={filters.outcome}
          onSelect={outcome => {
            onChange(selectSecurityFindingOutcome(filters, outcome));
          }}
        />
        <FilterSection
          title={t('securityAgent.filter.slaStatus')}
          options={slaStatusOptions}
          selected={Boolean(filters.overdue)}
          onSelect={overdue => {
            onChange({ ...filters, overdue: overdue ? true : undefined });
          }}
        />
        <FilterSection
          title={t('securityAgent.filter.sortBy')}
          options={sortOptions}
          selected={filters.sortBy}
          onSelect={sortBy => {
            onChange({ ...filters, sortBy });
          }}
        />
      </View>
    </View>
  );
}
