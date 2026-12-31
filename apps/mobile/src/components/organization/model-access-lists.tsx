/* eslint-disable max-lines -- one list component owns both rows tables and the provider filter sheet wiring. */
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { StateSurface } from '@/components/centered-state-surface';
import {
  ProviderFilterSheet,
  type ProviderFilterSheetDataState,
} from '@/components/organization/provider-filter-sheet';
import { Button } from '@/components/ui/button';
import { FilterChip } from '@/components/ui/filter-chip';
import { SearchX } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Text } from '@/components/ui/text';
import { TAB_SCREEN_TRAILING_GAP, useTabScreenFrame } from '@/components/tab-screen';
import {
  canonicalProviders,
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
import {
  activeProviderFilterCount,
  hasActiveProviderFilters,
  headquartersOptions,
  matchesProviderFilters,
  type ModelProviderDetails,
  NO_PROVIDER_FILTERS,
  providerFilterRow,
  type ProviderFiltersState,
  providerPolicySummaries,
} from '@/lib/organization/provider-filters';

const listStyle = { flex: 1 } satisfies ViewStyle;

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
  showControls = true,
}: Readonly<{
  description: string;
  searchPlaceholder: string;
  search: string;
  onSearchChange: (next: string) => void;
  filter?: ReactNode;
  bulk: ReactNode;
  /** `false` renders the description alone, for a list with nothing to search. */
  showControls?: boolean;
}>) {
  return (
    <View className="gap-3 pt-3 pb-3">
      <Text variant="muted">{description}</Text>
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
            {bulk}
          </View>
        </>
      ) : null}
    </View>
  );
}

function NoMatch({ label }: Readonly<{ label: string }>) {
  // The list's own frame already reserves the bottom chrome (the tab bar, or the
  // IME while the keyboard is up), so the state nests a surface with no reserve
  // of its own: its band is the box the content container hands it. Without
  // this the centred state would subtract the tab-bar band a second time and
  // pin itself above a band it cannot fit.
  return (
    <StateSurface className="flex-1" bottomInset={0}>
      {/* The content container carries the page gutter, so the state adds none. */}
      <EmptyState icon={SearchX} title={label} inset="none" />
    </StateSurface>
  );
}

type ProviderAllowListProps = Readonly<{
  providers: readonly string[];
  names: Readonly<Record<string, string>>;
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  disabled: boolean;
  /** The gateway snapshot; omitted or missing providers have unknown policy data. */
  providerDetails?: ModelProviderDetails;
  providerDetailsIsPending?: boolean;
  providerDetailsIsError?: boolean;
  providerDetailsIsFetching?: boolean;
  onRetryProviderDetails?: () => void;
}>;

type ProviderAllowListViewProps = ProviderAllowListProps &
  Readonly<{
    filters: ProviderFiltersState;
    onFiltersChange: (next: ProviderFiltersState) => void;
  }>;

/**
 * The organization's allowed providers list and filter sheet against the
 * filter state its owner holds. Kept separate from the stateful wrapper so the
 * design-gate fixture renders the same list and sheet against fixed filters.
 */
export function ProviderAllowListView({
  providers,
  names,
  draft,
  onChange,
  disabled,
  providerDetails,
  providerDetailsIsPending = false,
  providerDetailsIsError = false,
  providerDetailsIsFetching = false,
  onRetryProviderDetails = () => undefined,
  filters,
  onFiltersChange,
}: ProviderAllowListViewProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const enabledSlugs = useMemo(
    () => new Set(canonicalProviders(draft.providerAllowList)),
    [draft.providerAllowList]
  );
  const summaries = useMemo(
    () =>
      providerPolicySummaries(providerDetails, [
        ...draft.modelAllowList,
        ...(draft.pendingAutoEnable ?? []),
      ]),
    [draft.modelAllowList, draft.pendingAutoEnable, providerDetails]
  );
  const providerHeadquartersOptions = useMemo(
    () => headquartersOptions(providerDetails),
    [providerDetails]
  );
  // A row is searchable by its slug and by the name it shows, so a query typed
  // from either answer finds it.
  const searchableProviders = useMemo(
    () =>
      providers.map(provider => {
        const answer = names[provider];
        const name = answer === undefined || answer.trim() === '' ? undefined : answer;
        const slug = normalizeInferenceProviderId(provider);
        return {
          provider,
          fields: prepareSearchFields([provider, name]),
          row: providerFilterRow({
            enabled: enabledSlugs.has(slug),
            summary: summaries.get(slug),
          }),
        };
      }),
    [enabledSlugs, names, providers, summaries]
  );
  const searchQuery = useMemo(() => prepareSearchQuery(search), [search]);
  const shown = useMemo(
    () =>
      searchableProviders
        .filter(
          row =>
            matchesPreparedSearch(row.fields, searchQuery) &&
            matchesProviderFilters(row.row, filters)
        )
        .map(row => row.provider),
    [filters, searchQuery, searchableProviders]
  );
  const activeFilterCount = activeProviderFilterCount(filters);
  const filtersActive = hasActiveProviderFilters(filters);
  // With no row at all there is nothing to search and nothing to act on in
  // bulk, so the intro line and the empty state are the whole tab. A query or
  // active filter keeps the controls, so its no-match state can still be undone.
  const showControls = providers.length > 0 || search.trim() !== '' || filtersActive;
  const filterSheetState: ProviderFilterSheetDataState = (() => {
    if (providerDetails === undefined && providerDetailsIsPending) {
      return { status: 'loading' };
    }
    if (providerDetails === undefined && providerDetailsIsError) {
      return {
        status: 'error',
        isFetching: providerDetailsIsFetching,
        onRetry: onRetryProviderDetails,
      };
    }
    return { status: 'ready', headquartersOptions: providerHeadquartersOptions };
  })();

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<string>) => {
      const answer = names[item];
      // An empty or blank answer is no answer: a row titled with it would read
      // as a blank row rather than as the provider.
      const name = answer === undefined || answer.trim() === '' ? undefined : answer;
      return (
        <RowGroupItem
          position={rowGroupPosition({ first: index === 0, last: index === shown.length - 1 })}
        >
          <PreferenceRow
            title={name ?? item}
            value={draft.providerAllowList.includes(item)}
            disabled={disabled}
            onValueChange={next => {
              onChange(toggleProvider(draft, item, next));
            }}
          />
        </RowGroupItem>
      );
    },
    [draft, disabled, names, onChange, shown.length]
  );

  // Three causes leave the list empty: a query filtered every provider out, a
  // filter left none shown, or the catalog names no provider at all.
  let emptyLabel = t('organizationModelAccess.providersNone');
  if (search.trim() !== '') {
    emptyLabel = t('organizationModelAccess.providersEmpty');
  } else if (filtersActive) {
    emptyLabel = t('organizationModelAccess.providersFiltersEmpty');
  }
  const filterLabel =
    activeFilterCount > 0
      ? t('organizationModelAccess.providerFiltersCount', { activeCount: activeFilterCount })
      : t('organizationModelAccess.providerFilters');

  return (
    <>
      {/* The frame reserves the tab-bar band, or the IME band while the keyboard
          is up, so a filtered result's empty state stays above the keyboard. The
          IME band replaces the tab-bar band rather than stacking on it. */}
      <View className="flex-1" style={frameStyle} onLayout={measureFrame}>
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
              filter={
                <>
                  <FilterChip
                    label={filterLabel}
                    selected={activeFilterCount > 0}
                    onPress={() => {
                      setFilterSheetOpen(true);
                    }}
                  />
                  {filtersActive ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onPress={() => {
                        onFiltersChange(NO_PROVIDER_FILTERS);
                      }}
                    >
                      <Text>{t('common.clearFilters')}</Text>
                    </Button>
                  ) : null}
                </>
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
          ListEmptyComponent={<NoMatch label={emptyLabel} />}
        />
      </View>
      <ProviderFilterSheet
        visible={filterSheetOpen}
        onClose={() => {
          setFilterSheetOpen(false);
        }}
        filters={filters}
        onFiltersChange={onFiltersChange}
        state={filterSheetState}
      />
    </>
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
export function ProviderAllowList(props: ProviderAllowListProps) {
  const [filters, setFilters] = useState<ProviderFiltersState>(NO_PROVIDER_FILTERS);
  return <ProviderAllowListView {...props} filters={filters} onFiltersChange={setFilters} />;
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
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [deniedOnly, setDeniedOnly] = useState(false);
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const enabled = useMemo(() => new Set(draft.modelAllowList), [draft.modelAllowList]);
  const searchableModels = useMemo(
    () => models.map(model => ({ model, fields: prepareSearchFields([model.name, model.id]) })),
    [models]
  );
  const searchQuery = useMemo(() => prepareSearchQuery(search), [search]);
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
    <View className="flex-1" style={frameStyle} onLayout={measureFrame}>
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
    </View>
  );
}
