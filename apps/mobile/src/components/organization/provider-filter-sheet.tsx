import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { Globe } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  availableHeadquartersOptions,
  countryDisplayName,
  normalizeCountryCode,
  PROVIDER_POLICY_FILTER_LABEL_KEYS,
  type ProviderFilters,
  type ProviderMetadataState,
  type ProviderPolicyFilter,
  toggleHeadquartersFilter,
} from '@/lib/organization/provider-filters';
import { cn } from '@/lib/utils';

const POLICY_FILTER_OPTIONS: readonly ProviderPolicyFilter[] = ['all', 'yes', 'no'];
const LOCATION_SKELETON_ROWS = [0, 1] as const;

type ProviderFilterSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  filters: ProviderFilters;
  onFiltersChange: (next: ProviderFilters) => void;
  headquarters: readonly string[];
  onHeadquartersChange: (next: readonly string[]) => void;
  metadata: ProviderMetadataState;
  onRetryMetadata?: () => void;
  metadataIsFetching?: boolean;
}>;

/**
 * The native provider filter sheet: No training and ZDR policy selectors plus
 * a multi-select headquarters list. Missing metadata shows a loading
 * skeleton, a retryable error, or an empty location state instead of inventing
 * data for the filters.
 */
export function ProviderFilterSheet({
  visible,
  onClose,
  filters,
  onFiltersChange,
  headquarters,
  onHeadquartersChange,
  metadata,
  onRetryMetadata,
  metadataIsFetching = false,
}: Readonly<ProviderFilterSheetProps>) {
  const { t, i18n } = useTranslation();
  const locationOptions = useMemo(
    () =>
      metadata.status === 'ready'
        ? availableHeadquartersOptions(metadata.bySlug.values(), i18n.language)
        : [],
    [i18n.language, metadata]
  );

  const locationBody: ReactNode = (() => {
    if (metadata.status === 'loading') {
      return (
        <RowGroup>
          {LOCATION_SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} />
          ))}
        </RowGroup>
      );
    }
    if (metadata.status === 'error') {
      return (
        <QueryError
          title={t('organizationModelAccess.providerMetadataError')}
          message={t('organizationModelAccess.providerMetadataErrorDescription')}
          onRetry={onRetryMetadata}
          isRetrying={metadataIsFetching}
          placement="top"
          compact
        />
      );
    }
    if (locationOptions.length === 0) {
      return (
        <EmptyState
          icon={Globe}
          title={t('organizationModelAccess.providerFilterLocationEmpty')}
          placement="top"
          compact
        />
      );
    }
    return (
      <ScrollView className="max-h-80" nestedScrollEnabled>
        <RowGroup>
          {locationOptions.map(code => {
            const normalizedCode = normalizeCountryCode(code);
            const selected = headquarters.some(
              item => normalizeCountryCode(item) === normalizedCode
            );
            return (
              <ChoiceRow
                key={code}
                label={countryDisplayName(code, i18n.language)}
                selected={selected}
                multi
                testID={`provider-filter-location-${code}`}
                onPress={() => {
                  onHeadquartersChange(toggleHeadquartersFilter(headquarters, code));
                }}
              />
            );
          })}
        </RowGroup>
      </ScrollView>
    );
  })();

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
      <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
        <Section label={t('organizationModelAccess.providerFilterNoTraining')}>
          <View className="flex-row flex-wrap gap-2">
            {POLICY_FILTER_OPTIONS.map(value => {
              const label = t(PROVIDER_POLICY_FILTER_LABEL_KEYS[value]);
              return (
                <FilterChip
                  key={value}
                  label={label}
                  accessibilityLabel={t('organizationModelAccess.providerFilterChipNoTraining', {
                    value: label,
                  })}
                  selected={filters.noTraining === value}
                  testID={`provider-filter-no-training-${value}`}
                  onPress={() => {
                    onFiltersChange({ ...filters, noTraining: value });
                  }}
                />
              );
            })}
          </View>
        </Section>
        <Section label={t('organizationModelAccess.providerFilterZdr')}>
          <View className="flex-row flex-wrap gap-2">
            {POLICY_FILTER_OPTIONS.map(value => {
              const label = t(PROVIDER_POLICY_FILTER_LABEL_KEYS[value]);
              return (
                <FilterChip
                  key={value}
                  label={label}
                  accessibilityLabel={t('organizationModelAccess.providerFilterChipZdr', {
                    value: label,
                  })}
                  selected={filters.zdr === value}
                  testID={`provider-filter-zdr-${value}`}
                  onPress={() => {
                    onFiltersChange({ ...filters, zdr: value });
                  }}
                />
              );
            })}
          </View>
        </Section>
        <Section label={t('organizationModelAccess.providerFilterLocation')}>
          {locationBody}
        </Section>
      </View>
    </Sheet>
  );
}
