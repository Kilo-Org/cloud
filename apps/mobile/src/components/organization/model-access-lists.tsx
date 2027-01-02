/* eslint-disable max-lines -- the two allow lists share their frame, search/filter header, and bulk action handling in one module. */
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { StateSurface } from '@/components/centered-state-surface';
import { Button } from '@/components/ui/button';
import { FilterChip } from '@/components/ui/filter-chip';
import { SearchX } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Text } from '@/components/ui/text';
import { TAB_SCREEN_TRAILING_GAP, useTabScreenFrame } from '@/components/tab-screen';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import {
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

/** The search field, filter toggle and bulk actions both lists carry above their rows. */
function ListHeader({
  description,
  showDescription = true,
  searchPlaceholder,
  search,
  onSearchChange,
  filter,
  bulk,
  showControls = true,
}: Readonly<{
  description: string;
  /** `false` drops the intro copy when the owning screen already explains the policy. */
  showDescription?: boolean;
  searchPlaceholder: string;
  search: string;
  onSearchChange: (next: string) => void;
  filter?: ReactNode;
  bulk?: ReactNode;
  /** `false` renders the description alone, for a list with nothing to search. */
  showControls?: boolean;
}>) {
  return (
    <View className="gap-2 pt-2 pb-2">
      {showDescription ? <Text variant="muted">{description}</Text> : null}
      {showControls ? (
        <>
          <View className="flex-row items-center gap-2">
            <SearchField
              className="flex-1"
              defaultValue={search}
              placeholder={searchPlaceholder}
              hasText={search !== ''}
              onChangeText={onSearchChange}
            />
            {filter}
          </View>
          {bulk === null || bulk === undefined ? null : (
            <View className="flex-row flex-wrap items-center gap-2">{bulk}</View>
          )}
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
  showDescription = true,
  reserveBottomBand = true,
}: Readonly<{
  providers: readonly string[];
  names: Readonly<Record<string, string>>;
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  disabled: boolean;
  showDescription?: boolean;
  /** A list above a pinned footer lets the footer own the bottom band. */
  reserveBottomBand?: boolean;
}>) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  // A row is searchable by its slug and by the name it shows, so a query typed
  // from either answer finds it.
  const searchableProviders = useMemo(
    () =>
      providers.map(provider => ({
        provider,
        fields: prepareSearchFields([provider, names[provider]]),
      })),
    [names, providers]
  );
  const searchQuery = useMemo(() => prepareSearchQuery(search), [search]);
  const shown = useMemo(
    () =>
      searchableProviders
        .filter(row => matchesPreparedSearch(row.fields, searchQuery))
        .map(row => row.provider),
    [searchQuery, searchableProviders]
  );
  // With no row at all there is nothing to search and nothing to act on in
  // bulk, so the intro line and the empty state are the whole tab. A query
  // typed over a non-empty list keeps the controls, so its no-match state can
  // still be undone.
  const showControls = providers.length > 0 || search.trim() !== '';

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

  // Two causes leave the list empty: a query filtered every provider out, or
  // the catalog names no provider at all.
  const emptyLabel = search.trim()
    ? t('organizationModelAccess.providersEmpty')
    : t('organizationModelAccess.providersNone');

  return (
    // The frame reserves the tab-bar band, or the IME band while the keyboard
    // is up, so a filtered result's empty state stays above the keyboard. The
    // IME band replaces the tab-bar band rather than stacking on it.
    <View
      className="flex-1"
      style={reserveBottomBand ? frameStyle : sideInsetMarginStyle}
      onLayout={reserveBottomBand ? measureFrame : undefined}
    >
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
            showDescription={showDescription}
            searchPlaceholder={t('profile.providerKeys.searchProviders')}
            search={search}
            onSearchChange={setSearch}
            showControls={showControls}
            bulk={
              disabled ? null : (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={shown.length === 0}
                    onPress={() => {
                      onChange(setProvidersAllowed(draft, shown, true));
                    }}
                  >
                    <Text>{t('organizationModelAccess.allowAllShown')}</Text>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={shown.length === 0}
                    onPress={() => {
                      onChange(setProvidersAllowed(draft, shown, false));
                    }}
                  >
                    <Text>{t('organizationModelAccess.denyAllShown')}</Text>
                  </Button>
                </>
              )
            }
          />
        }
        ListEmptyComponent={<NoMatch label={emptyLabel} />}
      />
    </View>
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
  showDescription = true,
  reserveBottomBand = true,
}: Readonly<{
  models: readonly ModelRow[];
  draft: ModelAccessDraft;
  onChange: (next: ModelAccessDraft) => void;
  disabled: boolean;
  showDescription?: boolean;
  /** A list above a pinned footer lets the footer own the bottom band. */
  reserveBottomBand?: boolean;
}>) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [deniedOnly, setDeniedOnly] = useState(false);
  const { frameStyle, measureFrame } = useTabScreenFrame();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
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
    <View
      className="flex-1"
      style={reserveBottomBand ? frameStyle : sideInsetMarginStyle}
      onLayout={reserveBottomBand ? measureFrame : undefined}
    >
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
            showDescription={showDescription}
            searchPlaceholder={t('common.searchModels')}
            search={search}
            onSearchChange={setSearch}
            filter={
              <FilterChip
                label={t('organizationModelAccess.modelsDeniedOnly')}
                selected={deniedOnly}
                quiet
                onPress={() => {
                  setDeniedOnly(current => !current);
                }}
              />
            }
            bulk={
              disabled ? null : (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={shownIds.length === 0}
                    onPress={() => {
                      onChange(setModelsAllowed(draft, shownIds, true));
                    }}
                  >
                    <Text>{t('organizationModelAccess.allowAllShown')}</Text>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={shownIds.length === 0}
                    onPress={() => {
                      onChange(setModelsAllowed(draft, shownIds, false));
                    }}
                  >
                    <Text>{t('organizationModelAccess.denyAllShown')}</Text>
                  </Button>
                </>
              )
            }
          />
        }
        ListEmptyComponent={<NoMatch label={emptyLabel} />}
      />
    </View>
  );
}
