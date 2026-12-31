import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  countryLabel,
  hasActiveProviderFilters,
  NO_PROVIDER_FILTERS,
  type ProviderFiltersState,
  type ProviderPolicyFilter,
} from '@/lib/organization/provider-filters';
import { cn } from '@/lib/utils';

const SKELETON_ROWS = [0, 1, 2, 3] as const;
const SHEET_BODY_MAX_WINDOW_FRACTION = 0.5;

export type ProviderFilterSheetDataState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'error'; isFetching: boolean; onRetry: () => void }>
  | Readonly<{ status: 'ready'; headquartersOptions: readonly string[] }>;

type ProviderFilterSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  filters: ProviderFiltersState;
  onFiltersChange: (filters: ProviderFiltersState) => void;
  state: ProviderFilterSheetDataState;
}>;

function PolicyFilterSection({
  label,
  value,
  onChange,
}: Readonly<{
  label: string;
  value: ProviderPolicyFilter;
  onChange: (next: ProviderPolicyFilter) => void;
}>) {
  const { t } = useTranslation();
  const options = [
    { value: 'all' as const, label: t('common.all') },
    { value: 'yes' as const, label: t('organizationModelAccess.providerPolicyReported') },
    {
      value: 'no' as const,
      label: t('organizationModelAccess.providerPolicyNotGuaranteed'),
    },
  ];
  return (
    <View className="gap-2">
      <Text variant="caption">{label}</Text>
      <View className="flex-row flex-wrap items-center gap-2">
        {options.map(option => (
          <FilterChip
            key={option.value}
            label={option.label}
            selected={value === option.value}
            onPress={() => {
              onChange(option.value);
            }}
          />
        ))}
      </View>
    </View>
  );
}

/**
 * The organization Providers tab's filter sheet. It owns the training-policy,
 * prompt-retention, provider-location and enabled-only controls, and renders
 * the catalog snapshot's loading, empty, error and happy states so the list
 * stays usable while the policy data is still arriving.
 */
export function ProviderFilterSheet({
  visible,
  onClose,
  filters,
  onFiltersChange,
  state,
}: ProviderFilterSheetProps) {
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={t('organizationModelAccess.providerFiltersTitle')}
        onDone={onClose}
        variant="close"
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <ScrollView
        style={{ maxHeight: Math.round(windowHeight * SHEET_BODY_MAX_WINDOW_FRACTION) }}
        showsVerticalScrollIndicator={false}
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
      >
        <View className="gap-3">
          <RowGroup>
            <PreferenceRow
              title={t('organizationModelAccess.providerEnabledOnly')}
              value={filters.enabledOnly}
              disabled={false}
              onValueChange={enabledOnly => {
                onFiltersChange({ ...filters, enabledOnly });
              }}
            />
          </RowGroup>
          {state.status === 'loading' ? (
            <RowGroup>
              {SKELETON_ROWS.map(row => (
                <RowSkeleton key={row} subtitle />
              ))}
            </RowGroup>
          ) : null}
          {state.status === 'error' ? (
            <QueryError
              compact
              placement="top"
              message={t('organizationModelAccess.providersUnavailable')}
              onRetry={() => {
                state.onRetry();
              }}
              isRetrying={state.isFetching}
            />
          ) : null}
          {state.status === 'ready' ? (
            <>
              <PolicyFilterSection
                label={t('organizationModelAccess.providerNoTraining')}
                value={filters.noTraining}
                onChange={noTraining => {
                  onFiltersChange({ ...filters, noTraining });
                }}
              />
              <PolicyFilterSection
                label={t('organizationModelAccess.providerZdr')}
                value={filters.zdr}
                onChange={zdr => {
                  onFiltersChange({ ...filters, zdr });
                }}
              />
              <View className="gap-2">
                <Text variant="caption">{t('organizationModelAccess.providerHeadquarters')}</Text>
                {state.headquartersOptions.length === 0 ? (
                  <Text variant="muted">
                    {t('organizationModelAccess.providerHeadquartersEmpty')}
                  </Text>
                ) : (
                  <RowGroup>
                    {state.headquartersOptions.map(code => {
                      const selected = filters.headquarters.includes(code);
                      return (
                        <ChoiceRow
                          key={code}
                          label={countryLabel(code)}
                          selected={selected}
                          multi
                          onPress={() => {
                            onFiltersChange({
                              ...filters,
                              headquarters: selected
                                ? filters.headquarters.filter(item => item !== code)
                                : [...filters.headquarters, code],
                            });
                          }}
                        />
                      );
                    })}
                  </RowGroup>
                )}
              </View>
            </>
          ) : null}
          {hasActiveProviderFilters(filters) ? (
            <Button
              variant="outline"
              onPress={() => {
                onFiltersChange(NO_PROVIDER_FILTERS);
              }}
            >
              <Text>{t('common.clearFilters')}</Text>
            </Button>
          ) : null}
        </View>
      </ScrollView>
    </Sheet>
  );
}
