/* eslint-disable max-lines -- both allow lists share search, bulk controls and the provider filter surface */
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useColorScheme, View, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';

import { EmptyState, StateAction } from '@/components/empty-state';
import { StateSurface } from '@/components/centered-state-surface';
import { ProviderDetailsSheet } from '@/components/organization/provider-details-sheet';
import { ProviderFilterSheet } from '@/components/organization/provider-filter-sheet';
import { ProviderPolicyBadges } from '@/components/organization/provider-policy-badges';
import { Button } from '@/components/ui/button';
import { FilterChip } from '@/components/ui/filter-chip';
import { RotateCcw, SearchX, SlidersHorizontal, X } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Text } from '@/components/ui/text';
import { TAB_SCREEN_TRAILING_GAP, useTabScreenFrame } from '@/components/tab-screen';
import { formatList } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { selectionHaptic } from '@/lib/haptics';
import { cn } from '@/lib/utils';
import {
  type CatalogModel,
  matchesPreparedSearch,
  type ModelAccessDraft,
  type ModelRow,
  modelRowNote,
  prepareSearchFields,
  prepareSearchQuery,
  setModelsAllowed,
  setProvidersAllowed,
  toggleModel,
  toggleProvider,
} from '@/lib/organization/model-access';
import { type ProviderDetailsPayload } from '@/lib/organization/provider-details';
import {
  activeProviderFilterCount,
  clearProviderFilters,
  countryDisplayName,
  hasActiveProviderFilters,
  matchesProviderFilters,
  NO_PROVIDER_FILTERS,
  PROVIDER_POLICY_FILTER_LABEL_KEYS,
  type ProviderFilters,
  type ProviderMetadataState,
  providerPolicyBadgeLabelKey,
  providerPolicyBadges,
  type ProviderPolicySummary,
  toggleHeadquartersFilter,
} from '@/lib/organization/provider-filters';

const listStyle = { flex: 1 } satisfies ViewStyle;
const LOADING_PROVIDER_METADATA: ProviderMetadataState = { status: 'loading' };
const EMPTY_PROVIDER_METADATA: ReadonlyMap<string, ProviderPolicySummary> = new Map();

// The frame reserves the tab-bar band, or the IME band while the keyboard is
// up, so the content keeps only the room below its last row. The container also
// grows to the viewport: the empty state is a centred one, and it must take the
// band the list still shows instead of its own height below the header, or a
// search that matches nothing would open on a clipped state.
const listContentStyle = {
  flexGrow: 1,
  paddingBottom: TAB_SCREEN_TRAILING_GAP,
} satisfies ViewStyle;

/** The search field and filter row both lists carry above their rows. */
function ListHeader({
  description,
  searchPlaceholder,
  search,
  onSearchChange,
  filter,
  bulk,
  notice,
  activeFilters,
  showControls = true,
}: Readonly<{
  description: string;
  searchPlaceholder: string;
  search: string;
  onSearchChange: (next: string) => void;
  filter?: ReactNode;
  bulk: ReactNode;
  notice?: ReactNode;
  activeFilters?: ReactNode;
  /** `false` renders the description alone, for a list with nothing to search. */
  showControls?: boolean;
}>) {
  return (
    <View className="gap-3 pt-3 pb-3">
      <Text variant="muted">{description}</Text>
      {notice}
      {showControls ? (
        <>
          <SearchField
            defaultValue={search}
            placeholder={searchPlaceholder}
            hasText={search !== ''}
            onChangeText={onSearchChange}
          />
          <View className="flex-row flex-wrap items-center gap-2">
            {filter}
            <View className="flex-row items-center gap-2">{bulk}</View>
          </View>
          {activeFilters}
        </>
      ) : null}
    </View>
  );
}

function NoMatch({ label, action }: Readonly<{ label: string; action?: ReactNode }>) {
  // The list's own frame already reserves the bottom chrome (the tab bar, or the
  // IME while the keyboard is up), so the state nests a surface with no reserve
  // of its own: its band is the box the content container hands it. Without
  // this the centred state would subtract the tab-bar band a second time and
  // pin itself above a band it cannot fit.
  return (
    <StateSurface className="flex-1" bottomInset={0}>
      {/* The content container carries the page gutter, so the state adds none. */}
      <EmptyState icon={SearchX} title={label} action={action} inset="none" />
    </StateSurface>
  );
}

function RemovableFilterChip({
  label,
  accessibilityLabel,
  onPress,
  testID,
}: Readonly<{
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  testID: string;
}>) {
  const colors = useThemeColors();
  return (
    <Button
      variant="secondary"
      size="sm"
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      onPress={onPress}
    >
      <Text numberOfLines={1}>{label}</Text>
      <X size={14} color={colors.secondaryForeground} />
    </Button>
  );
}

function ProviderSwitchRow({
  title,
  metadata,
  metadataLoading = false,
  value,
  disabled,
  onValueChange,
  onOpenDetails,
  testID,
}: Readonly<{
  title: string;
  metadata?: ProviderPolicySummary;
  metadataLoading?: boolean;
  value: boolean;
  disabled: boolean;
  onValueChange: (next: boolean) => void;
  onOpenDetails: () => void;
  testID?: string;
}>) {
  const { t, i18n: activeI18n } = useTranslation();
  const colors = useThemeColors();
  const isDark = useColorScheme() === 'dark';
  const switchColors =
    isDark || disabled
      ? undefined
      : {
          thumbColor: colors.primaryForeground,
          trackColor: { false: colors.mutedForeground, true: colors.primary },
        };
  const badgeLabels = providerPolicyBadges(metadata).map(badge =>
    t(providerPolicyBadgeLabelKey(badge))
  );
  const headquarters =
    metadata?.headquarters === undefined
      ? undefined
      : countryDisplayName(metadata.headquarters, activeI18n.language);
  const spokenLabel = formatList(
    [title, ...badgeLabels, ...(headquarters === undefined ? [] : [headquarters])],
    activeI18n.language
  );
  const detailsLabel = t('organizationModelAccess.providerDetailsA11y', { provider: title });
  const flip = () => {
    onValueChange(!value);
  };
  const pressRow = () => {
    selectionHaptic();
    onOpenDetails();
  };
  return (
    <RowFrame
      testID={testID}
      className="gap-2"
      pressTarget="content"
      contentAccessibilityLabel={detailsLabel}
      trailing={{
        kind: 'switch',
        value,
        onValueChange: flip,
        disabled,
        thumbColor: switchColors?.thumbColor,
        trackColor: switchColors?.trackColor,
        accessibilityLabel: spokenLabel,
        accessibilityState: { disabled, checked: value },
      }}
      onPress={pressRow}
      disabled={disabled}
    >
      <Text className={cn('text-sm font-medium', disabled && 'text-muted-foreground')}>
        {title}
      </Text>
      <ProviderPolicyBadges metadata={metadata} loading={metadataLoading} />
    </RowFrame>
  );
}

/**
 * The organization's allowed providers: one switch per provider the catalog can
 * route to. An empty allow list would block every model, so the switch row
 * reads the draft's own membership rather than a separate flag.
 *
 * A row is titled with the provider's display name, one line per provider. A
 * provider whose name the gateway does not answer for keeps the slug as its
 * title, with no second line; an empty name counts as no answer.
 */
export function ProviderAllowList({
  providers,
  names,
  draft,
  onChange,
  disabled,
  metadata = LOADING_PROVIDER_METADATA,
  metadataIsFetching = false,
  onRetryMetadata,
  initialFilters = NO_PROVIDER_FILTERS,
  initialHeadquarters = [],
  initialFilterSheetVisible = false,
  catalog = [],
  modelRows = [],
  providerDetails,
  providerDetailsIsPending = false,
  providerDetailsIsError = false,
  providerDetailsIsFetching = false,
  onRetryProviderDetails = () => undefined,
}: Readonly<{
  providers: readonly string[];
  names: Readonly<Record<string, string>>;
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  disabled: boolean;
  metadata?: ProviderMetadataState;
  metadataIsFetching?: boolean;
  onRetryMetadata?: () => void;
  initialFilters?: ProviderFilters;
  initialHeadquarters?: readonly string[];
  initialFilterSheetVisible?: boolean;
  catalog?: readonly CatalogModel[];
  modelRows?: readonly ModelRow[];
  providerDetails?: ProviderDetailsPayload;
  providerDetailsIsPending?: boolean;
  providerDetailsIsError?: boolean;
  providerDetailsIsFetching?: boolean;
  onRetryProviderDetails?: () => void;
}>) {
  const { t, i18n: activeI18n } = useTranslation();
  const colors = useThemeColors();
  const [search, setSearch] = useState('');
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [filters, setFilters] = useState<ProviderFilters>(initialFilters);
  const [headquarters, setHeadquarters] = useState<readonly string[]>(initialHeadquarters);
  const [filterSheetVisible, setFilterSheetVisible] = useState(initialFilterSheetVisible);
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const metadataBySlug = metadata.status === 'ready' ? metadata.bySlug : EMPTY_PROVIDER_METADATA;
  // A row is searchable by its slug and by the name it shows, so a query typed
  // from either answer finds it.
  const searchableProviders = useMemo(
    () =>
      providers.map(provider => ({
        provider,
        fields: prepareSearchFields([provider, names[provider]], activeI18n.language),
      })),
    [activeI18n.language, names, providers]
  );
  const searchQuery = useMemo(
    () => prepareSearchQuery(search, activeI18n.language),
    [activeI18n.language, search]
  );
  const searchMatchedProviders = useMemo(
    () => searchableProviders.filter(row => matchesPreparedSearch(row.fields, searchQuery)),
    [searchQuery, searchableProviders]
  );
  const shown = useMemo(
    () =>
      searchMatchedProviders
        .filter(row => {
          const summary = metadataBySlug.get(normalizeInferenceProviderId(row.provider));
          return matchesProviderFilters(summary, filters, headquarters);
        })
        .map(row => row.provider),
    [filters, headquarters, metadataBySlug, searchMatchedProviders]
  );
  // With no row at all there is nothing to search and nothing to act on in
  // bulk, so the intro line and the empty state are the whole tab. A query
  // typed over a non-empty list keeps the controls, so its no-match state can
  // still be undone.
  const showControls = providers.length > 0 || search.trim() !== '';
  const activeCount = activeProviderFilterCount(filters, headquarters);
  const clearFilters = useCallback(() => {
    const cleared = clearProviderFilters();
    setFilters(cleared.filters);
    setHeadquarters(cleared.headquarters);
  }, []);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<string>) => {
      const answer = names[item];
      // An empty or blank answer is no answer: a row titled with it would read
      // as a blank row rather than as the provider.
      const name = answer === undefined || answer.trim() === '' ? undefined : answer;
      const summary = metadataBySlug.get(normalizeInferenceProviderId(item));
      return (
        <RowGroupItem
          position={rowGroupPosition({ first: index === 0, last: index === shown.length - 1 })}
        >
          <ProviderSwitchRow
            title={name ?? item}
            metadata={summary}
            metadataLoading={metadata.status === 'loading'}
            value={draft.providerAllowList.includes(item)}
            disabled={disabled}
            testID={`provider-row-${item}`}
            onOpenDetails={() => {
              setSelectedProvider(item);
            }}
            onValueChange={next => {
              onChange(toggleProvider(draft, item, next));
            }}
          />
        </RowGroupItem>
      );
    },
    [draft, disabled, metadata.status, metadataBySlug, names, onChange, shown.length]
  );

  const filterValueLabel = (value: 'yes' | 'no') => t(PROVIDER_POLICY_FILTER_LABEL_KEYS[value]);

  const metadataNotice =
    metadata.status === 'error' ? (
      <View className="flex-row items-center gap-3 rounded-xl border border-warn-tile-border bg-warn-tile-bg px-3 py-2">
        <Text className="flex-1 text-foreground">
          {t('organizationModelAccess.providerMetadataError')}
        </Text>
        <Button
          variant="outline"
          size="sm"
          loading={metadataIsFetching}
          disabled={onRetryMetadata === undefined}
          onPress={() => {
            onRetryMetadata?.();
          }}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      </View>
    ) : null;

  const filterDrivenEmpty =
    providers.length > 0 &&
    searchMatchedProviders.length > 0 &&
    hasActiveProviderFilters(filters, headquarters) &&
    shown.length === 0;

  const activeFiltersNode =
    activeCount === 0 ? null : (
      <View
        className="flex-row flex-wrap items-center gap-2"
        accessibilityLabel={t('usage.filters.activeFilters')}
      >
        {filters.noTraining === 'all' ? null : (
          <RemovableFilterChip
            label={t('organizationModelAccess.providerFilterChipNoTraining', {
              value: filterValueLabel(filters.noTraining),
            })}
            accessibilityLabel={t('organizationModelAccess.providerFilterRemove', {
              filter: t('organizationModelAccess.providerFilterChipNoTraining', {
                value: filterValueLabel(filters.noTraining),
              }),
            })}
            testID="provider-active-filter-no-training"
            onPress={() => {
              setFilters(current => ({ ...current, noTraining: 'all' }));
            }}
          />
        )}
        {filters.zdr === 'all' ? null : (
          <RemovableFilterChip
            label={t('organizationModelAccess.providerFilterChipZdr', {
              value: filterValueLabel(filters.zdr),
            })}
            accessibilityLabel={t('organizationModelAccess.providerFilterRemove', {
              filter: t('organizationModelAccess.providerFilterChipZdr', {
                value: filterValueLabel(filters.zdr),
              }),
            })}
            testID="provider-active-filter-zdr"
            onPress={() => {
              setFilters(current => ({ ...current, zdr: 'all' }));
            }}
          />
        )}
        {headquarters.map(code => {
          const locationName = countryDisplayName(code, activeI18n.language);
          return (
            <RemovableFilterChip
              key={code}
              label={t('organizationModelAccess.providerFilterChipLocation', {
                value: locationName,
              })}
              accessibilityLabel={t('organizationModelAccess.providerFilterRemove', {
                filter: locationName,
              })}
              testID={`provider-active-filter-location-${code}`}
              onPress={() => {
                setHeadquarters(current => toggleHeadquartersFilter(current, code));
              }}
            />
          );
        })}
        {filterDrivenEmpty ? null : (
          <Button variant="ghost" size="sm" onPress={clearFilters} testID="provider-clear-filters">
            <Text>{t('common.clearFilters')}</Text>
          </Button>
        )}
      </View>
    );
  const emptyLabel = (() => {
    if (providers.length === 0) {
      return t('organizationModelAccess.providersNone');
    }
    if (filterDrivenEmpty) {
      return t('organizationModelAccess.providersFilteredEmpty');
    }
    return t('organizationModelAccess.providersEmpty');
  })();
  const emptyAction = filterDrivenEmpty ? (
    <StateAction label={t('common.clearFilters')} icon={RotateCcw} onPress={clearFilters} />
  ) : undefined;
  const selectedAnswer = selectedProvider === null ? undefined : names[selectedProvider];
  const selectedName =
    selectedAnswer === undefined || selectedAnswer.trim() === ''
      ? (selectedProvider ?? undefined)
      : selectedAnswer;

  return (
    <>
      {/* The frame reserves the tab-bar band, or the IME band while the keyboard
          is up, so a filtered result's empty state stays above the keyboard. The
          IME band replaces the tab-bar band rather than stacking on it. */}
      <Animated.View className="flex-1" style={frameStyle} onLayout={measureFrame}>
        <FlashList
          data={shown}
          keyExtractor={provider => provider}
          renderItem={renderItem}
          style={listStyle}
          contentContainerClassName="px-4"
          contentContainerStyle={listContentStyle}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <ListHeader
              description={t('organizationModelAccess.providersDescription')}
              searchPlaceholder={t('profile.providerKeys.searchProviders')}
              search={search}
              onSearchChange={setSearch}
              showControls={showControls}
              notice={metadataNotice}
              activeFilters={activeFiltersNode}
              filter={
                <Button
                  variant="outline"
                  size="sm"
                  accessibilityLabel={t('organizationModelAccess.providerFiltersOpen')}
                  testID="provider-open-filters"
                  onPress={() => {
                    setFilterSheetVisible(true);
                  }}
                >
                  <SlidersHorizontal size={16} color={colors.foreground} />
                  <Text>{t('organizationModelAccess.providerFiltersOpen')}</Text>
                </Button>
              }
              bulk={
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disabled || shown.length === 0}
                    onPress={() => {
                      onChange(setProvidersAllowed(draft, shown, true));
                    }}
                  >
                    <Text>{t('organizationModelAccess.allowAllShown')}</Text>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disabled || shown.length === 0}
                    onPress={() => {
                      onChange(setProvidersAllowed(draft, shown, false));
                    }}
                  >
                    <Text>{t('organizationModelAccess.denyAllShown')}</Text>
                  </Button>
                </>
              }
            />
          }
          ListEmptyComponent={<NoMatch label={emptyLabel} action={emptyAction} />}
        />
        <ProviderFilterSheet
          visible={filterSheetVisible}
          onClose={() => {
            setFilterSheetVisible(false);
          }}
          filters={filters}
          onFiltersChange={setFilters}
          headquarters={headquarters}
          onHeadquartersChange={setHeadquarters}
          metadata={metadata}
          onRetryMetadata={onRetryMetadata}
          metadataIsFetching={metadataIsFetching}
        />
      </Animated.View>
      <ProviderDetailsSheet
        visible={selectedProvider !== null}
        providerSlug={selectedProvider ?? ''}
        providerName={selectedName}
        details={providerDetails}
        catalog={catalog}
        modelRows={modelRows}
        draft={draft}
        onChange={onChange}
        disabled={disabled}
        isPending={providerDetailsIsPending}
        isError={providerDetailsIsError}
        isFetching={providerDetailsIsFetching}
        onRetry={onRetryProviderDetails}
        onClose={() => {
          setSelectedProvider(null);
        }}
      />
    </>
  );
}

/**
 * The organization's enabled models: every model in the gateway's catalog with a
 * switch, on while the model is allowed. The list comes from the
 * unfiltered catalog, so a model the policy already denies still renders and
 * can be allowed again. Search and the denied-only filter narrow the list.
 *
 * A row is titled with the catalog name and shows the model id as its second
 * line only when the name differs from the id. A row whose name equals its id
 * (every entry the list synthesises for an id no catalog carries) shows
 * the title alone.
 */
export function ModelAllowList({
  models,
  draft,
  onChange,
  disabled,
}: Readonly<{
  models: readonly ModelRow[];
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  disabled: boolean;
}>) {
  const { t, i18n: activeI18n } = useTranslation();
  const [search, setSearch] = useState('');
  const [deniedOnly, setDeniedOnly] = useState(false);
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const enabled = useMemo(() => new Set(draft.modelAllowList), [draft.modelAllowList]);
  const searchableModels = useMemo(
    () =>
      models.map(model => ({
        model,
        fields: prepareSearchFields([model.name, model.id], activeI18n.language),
      })),
    [activeI18n.language, models]
  );
  const searchQuery = useMemo(
    () => prepareSearchQuery(search, activeI18n.language),
    [activeI18n.language, search]
  );
  const shown = useMemo(
    () =>
      searchableModels
        .filter(
          ({ model, fields }) =>
            matchesPreparedSearch(fields, searchQuery) &&
            (!deniedOnly || (!model.exempt && !enabled.has(model.id)))
        )
        .map(({ model }) => model),
    [deniedOnly, enabled, searchQuery, searchableModels]
  );
  const shownIds = shown.filter(model => !model.exempt).map(model => model.id);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ModelRow>) => (
      <RowGroupItem
        position={rowGroupPosition({ first: index === 0, last: index === shown.length - 1 })}
      >
        <PreferenceRow
          title={item.name}
          subtitle={item.id === item.name ? undefined : item.id}
          note={modelRowNote(item, t)}
          value={item.exempt === true || enabled.has(item.id)}
          disabled={disabled || item.exempt === true}
          onValueChange={next => {
            if (!disabled && !item.exempt) {
              onChange(toggleModel(draft, item.id, next));
            }
          }}
        />
      </RowGroupItem>
    ),
    [draft, disabled, enabled, onChange, shown.length, t]
  );

  const emptyLabel = (() => {
    if (deniedOnly && search.trim()) {
      return t('organizationModelAccess.modelsDeniedSearchEmpty');
    }
    if (deniedOnly) {
      return t('organizationModelAccess.modelsDeniedEmpty');
    }
    return t('organizationModelAccess.modelsEmpty');
  })();

  return (
    // The frame reserves the tab-bar band, or the IME band while the keyboard
    // is up, so a filtered result's empty state stays above the keyboard. The
    // IME band replaces the tab-bar band rather than stacking on it.
    <Animated.View className="flex-1" style={frameStyle} onLayout={measureFrame}>
      <FlashList
        data={shown}
        keyExtractor={model => model.id}
        renderItem={renderItem}
        style={listStyle}
        contentContainerClassName="px-4"
        contentContainerStyle={listContentStyle}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <ListHeader
            description={t('organizationModelAccess.modelsDescription')}
            searchPlaceholder={t('common.searchModels')}
            search={search}
            onSearchChange={setSearch}
            filter={
              <FilterChip
                label={t('organizationModelAccess.modelsDeniedOnly')}
                selected={deniedOnly}
                onPress={() => {
                  setDeniedOnly(current => !current);
                }}
              />
            }
            bulk={
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || shownIds.length === 0}
                  onPress={() => {
                    onChange(setModelsAllowed(draft, shownIds, true));
                  }}
                >
                  <Text>{t('organizationModelAccess.allowAllShown')}</Text>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || shownIds.length === 0}
                  onPress={() => {
                    onChange(setModelsAllowed(draft, shownIds, false));
                  }}
                >
                  <Text>{t('organizationModelAccess.denyAllShown')}</Text>
                </Button>
              </>
            }
          />
        }
        ListEmptyComponent={<NoMatch label={emptyLabel} />}
      />
    </Animated.View>
  );
}
