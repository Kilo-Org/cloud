/* eslint-disable max-lines -- the picker's catalog, selection, retry, and deferred slot updates share one mount surface */
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { selectionHaptic } from '@/lib/haptics';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { AlertCircle, Info, Plus, RefreshCw, SearchX, X } from '@/components/ui/icons';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { type TextInput, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { ModelPickerOptionRow } from '@/components/agents/model-selector';
import { EmptyState, StateAction } from '@/components/empty-state';
import { PickerSheet } from '@/components/picker-sheet';
import { SearchField } from '@/components/ui/search-field';
import { SectionHeader } from '@/components/ui/section-header';
import { Text } from '@/components/ui/text';
import { providerKeyAddHref } from '@/lib/byok/provider-key-scope';
import { useModelPreferences } from '@/lib/hooks/use-model-preferences';
import { useModelPickerPick } from '@/lib/hooks/use-model-picker-pick';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { favoriteToggleAction } from '@kilocode/app-shared/model-variants';
import {
  buildModelPickerRows,
  type ModelPickerRow,
  prepareModelPickerCatalog as prepareCatalog,
} from '@/lib/model-picker-rows';
import { resolveModelPickerSelection } from '@/lib/picker-bridge';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { parseParam } from '@/lib/route-params';
import { modelPickerSlot, UNFENCED_ROUTE_KEY, useRouteRegistry } from '@/lib/route-registry';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';

// The picker sheet renders its own scroll container (`scrollable={false}`), so
// the list fills the sheet's body.
const listStyle = { flex: 1 } satisfies ViewStyle;

// A stable empty catalog keeps the prepared-catalog memo and row derivation on
// the same `models` reference when no bridge has mounted yet.
const EMPTY_MODELS: SessionModelOption[] = [];

export function ModelPickerContent() {
  const router = useRouter();
  const colors = useThemeColors();
  const { t, i18n } = useTranslation();
  const { bottom } = useSafeAreaInsets();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { favorites, favoritesError, addFavorite, removeFavorite } = useModelPreferences(undefined);
  const favoriteIds = useMemo(() => new Set(favorites), [favorites]);
  const { routeKey: rawRouteKey } = useLocalSearchParams<{ routeKey?: string }>();
  const routeKey = parseParam(rawRouteKey) ?? UNFENCED_ROUTE_KEY;
  useRouteRegistry(routeKey);
  const [search, setSearch] = useState('');
  // The input stays urgent; the list derivation and its rows trail behind so a
  // typing burst on a large catalog does not filter/reconcile on every key.
  const query = useDeferredValue(search);
  // The input remains uncontrolled (iOS TextInput rules), so the in-field X
  // clears the native text imperatively and `search` stays the rows' source.
  const searchInputRef = useRef<TextInput>(null);
  const listRef = useRef<FlashListRef<ModelPickerRow>>(null);
  const [bridge, setBridge] = useState(() => modelPickerSlot.get(routeKey));
  const [selectedModel, setSelectedModel] = useState(bridge?.currentValue ?? '');
  const [selectedVariant, setSelectedVariant] = useState(bridge?.currentVariant ?? '');
  const selectedVariantRef = useRef(selectedVariant);
  const latestStateRef = useRef({ favorites, selectedModel, router });
  latestStateRef.current = { favorites, selectedModel, router };
  const { heldPick, holdPick, clearPick, commitPick } = useModelPickerPick(routeKey);
  // The route the sheet's state was read for. The same key re-focusing keeps
  // what the sheet shows; a different key is a different picker and reads the
  // slot again.
  const initialisedKeyRef = useRef(routeKey);
  const closePickerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const closePicker = useCallback(() => {
    commitPick();
    latestStateRef.current.router.back();
  }, [commitPick]);

  const cancelPicker = useCallback(() => {
    latestStateRef.current.router.back();
  }, []);

  // A caller that keeps no variant cannot apply an effort picked here, so the
  // rows leave the chips out and a model tap is the whole selection. Read from
  // the bridge rather than a prop: the slot is the picker route's only input.
  const acceptsVariant = bridge?.acceptsVariant ?? true;

  useFocusEffect(
    useCallback(() => {
      // A blur and the re-focus after it re-run this effect. The pick and the
      // rows the person is choosing between stay as they are; only a sheet
      // that is now showing another route's picker reads the slot again.
      if (initialisedKeyRef.current !== routeKey) {
        initialisedKeyRef.current = routeKey;
        const nextBridge = modelPickerSlot.get(routeKey);
        const nextVariant = nextBridge?.currentVariant ?? '';

        clearPick();
        selectedVariantRef.current = nextVariant;
        setBridge(nextBridge);
        setSelectedModel(nextBridge?.currentValue ?? '');
        setSelectedVariant(nextVariant);
      }
      setSearch('');
      searchInputRef.current?.clear();

      // A deferred catalog can publish its rows after this sheet mounts.
      const unsubscribe = modelPickerSlot.subscribe(() => {
        const nextBridge = modelPickerSlot.get(routeKey);
        if (nextBridge) {
          setBridge(current => (current === nextBridge ? current : nextBridge));
        }
      });

      return () => {
        unsubscribe();
        if (closePickerTimerRef.current) {
          clearTimeout(closePickerTimerRef.current);
          closePickerTimerRef.current = null;
        }

        modelPickerSlot.clear(routeKey);
      };
    }, [clearPick, routeKey])
  );

  const models = bridge?.options ?? EMPTY_MODELS;
  const catalog = useMemo(() => prepareCatalog(models, i18n.language), [models, i18n.language]);
  const rows = useMemo<ModelPickerRow[]>(
    () => buildModelPickerRows({ models, search: query, favoriteIds, preparedCatalog: catalog }),
    [models, query, favoriteIds, catalog]
  );

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [query]);

  // Shared by the in-field X and the "No matches" empty state's CTA: drops the
  // query and the input's visible text in one step, so the full list returns
  // without backspacing.
  const handleClearSearch = useCallback(() => {
    searchInputRef.current?.clear();
    setSearch('');
  }, []);

  // The favorite star button in ModelPickerOptionRow already fires its own
  // selection haptic on press — this callback must not fire a second one.
  const handleToggleFavorite = useCallback(
    (option: SessionModelOption) => {
      const action = favoriteToggleAction(option, latestStateRef.current.favorites);
      const target = action.type === 'remove' ? action.models : [action.model];
      const update = action.type === 'remove' ? removeFavorite : addFavorite;
      for (const model of target) {
        update({ model });
      }
    },
    [addFavorite, removeFavorite]
  );

  const handleSelectVariant = useCallback(
    (variant: string) => {
      selectionHaptic();
      dismissSearchPickerKeyboard();
      selectedVariantRef.current = variant;
      setSelectedVariant(variant);

      // A chip belongs to the row the sheet has selected, so the effort it
      // picks either joins the pick waiting for its close or makes the row the
      // sheet opened on a pick of its own.
      const pending = heldPick();
      const option =
        pending?.selection.option ??
        bridge?.options.find(candidate => candidate.id === latestStateRef.current.selectedModel);
      const pickedThrough = pending?.bridge ?? bridge;
      if (option !== undefined && pickedThrough !== undefined) {
        const selection = resolveModelPickerSelection({ options: [option] }, option.id, variant);
        if (selection !== null) {
          holdPick(pickedThrough, selection);
        }
      }

      if (closePickerTimerRef.current) {
        clearTimeout(closePickerTimerRef.current);
      }
      closePickerTimerRef.current = setTimeout(() => {
        closePickerTimerRef.current = null;
        closePicker();
      }, 175);
    },
    [bridge, closePicker, heldPick, holdPick]
  );

  const handleSelectModel = useCallback(
    (option: SessionModelOption) => {
      if (option.unavailable || !bridge) {
        return;
      }
      selectionHaptic();
      const selection = resolveModelPickerSelection(bridge, option.id, selectedVariantRef.current);
      if (!selection) {
        return;
      }

      // The pick is applied: close the search keyboard with it, so the chosen
      // row's check mark and its thinking-effort chips are visible whether or
      // not the sheet stays open for a variant choice.
      dismissSearchPickerKeyboard();
      holdPick(bridge, selection);
      selectedVariantRef.current = selection.variant;
      setSelectedModel(option.id);
      setSelectedVariant(selection.variant);
      if (!acceptsVariant || option.variants.length <= 1) {
        closePicker();
      }
    },
    [acceptsVariant, bridge, closePicker, holdPick]
  );

  // A remote session whose CLI reports no models projects one row with
  // `unavailable: true` and the session's current selection, so the sheet drew
  // a dead row with no explanation of why it could not be picked. The state
  // sits in the list header rather than in the zero-rows branch so the row the
  // session is on, the search field and the sheet's height keep their places;
  // `instance-picker`'s zero-instance state is the same shape. The state also
  // owns the way out: an unavailable model is a missing credential, so its one
  // action opens the provider-key form instead of leaving the sheet a dead end.
  // The state explains why nothing here is pickable; it does not change what a
  // row shows: the row the session is on still marks that model like every
  // other sheet's, because that is the session's selection, not a new pick.
  const allOptionsUnavailable =
    bridge !== undefined &&
    bridge.options.length > 0 &&
    bridge.options.every(option => option.unavailable === true);

  // Hoisted out of the list body: the inline arrow gave the virtualized list a
  // new renderer on every render, which re-rendered every mounted row. Height
  // differs between the group header and a model row, so `getItemType` lets
  // FlashList recycle the two apart.
  const renderItem = useCallback(
    ({ item }: { item: ModelPickerRow | undefined }) => {
      // A stale index past the end of the rows (see `keyExtractor` below).
      if (!item) {
        return null;
      }
      if (item.type === 'header') {
        return <SectionHeader inset label={item.title} />;
      }

      return (
        <ModelPickerOptionRow
          option={item.model}
          selected={item.model.id === selectedModel}
          selectedVariant={item.model.id === selectedModel ? selectedVariant : ''}
          acceptsVariant={acceptsVariant}
          isFavorite={item.isFavorite}
          showProvider={item.showsProvider}
          onSelectModel={handleSelectModel}
          onSelectVariant={handleSelectVariant}
          onToggleFavorite={handleToggleFavorite}
        />
      );
    },
    [
      acceptsVariant,
      handleSelectModel,
      handleSelectVariant,
      handleToggleFavorite,
      selectedModel,
      selectedVariant,
    ]
  );

  if (!bridge) {
    return (
      <PickerSheet
        title={t('agentChat.modelPicker.title')}
        onDone={closePicker}
        onCancel={cancelPicker}
        scrollable={false}
        expired
      />
    );
  }

  // The zero-row state's one way back. With a query, clearing it is the
  // recovery the Agents search empty state offers too, so the only exit from
  // "No matches" is not backspacing the query away. With an empty catalog
  // there is nothing to clear: a caller that can refetch it offers that, and
  // one that cannot keeps the state purely informational.
  const retryCatalog = bridge.retryCatalog;
  const clearSearchAction = query.trim() ? (
    <StateAction label={t('common.clearSearch')} icon={X} onPress={handleClearSearch} />
  ) : null;
  const retryAction = retryCatalog ? (
    <StateAction
      label={t('common.retry')}
      icon={RefreshCw}
      onPress={() => {
        // The sheet holds the pick it opened on; a refetch fills the caller's
        // catalog, not this bridge. Closing returns the person to the chip that
        // shows the arriving list, instead of leaving a sheet that keeps saying
        // nothing is available.
        retryCatalog();
        cancelPicker();
      }}
    />
  ) : null;
  const emptyStateAction = clearSearchAction ?? retryAction;
  const isLoadingCatalog = bridge.isLoading === true && rows.length === 0;

  return (
    <PickerSheet
      title={t('agentChat.modelPicker.title')}
      onDone={closePicker}
      onCancel={cancelPicker}
      scrollable={false}
      headerContent={
        <View>
          <SearchField
            className="mx-4 my-3"
            inputRef={searchInputRef}
            placeholder={t('common.searchModels')}
            hasText={search.length > 0}
            onChangeText={setSearch}
            onClear={handleClearSearch}
          />
          {favoritesError ? (
            <View className="mx-4 mb-3 flex-row items-center gap-1.5">
              <AlertCircle size={14} color={colors.destructive} />
              <Text className="text-xs text-destructive">{favoritesError}</Text>
            </View>
          ) : null}
        </View>
      }
    >
      {isLoadingCatalog && <EmptyState icon={Info} title={t('common.loading')} />}
      {!isLoadingCatalog && rows.length === 0 && (
        <EmptyState
          icon={query.trim() ? SearchX : Info}
          title={query.trim() ? t('agentChat.repoPicker.noMatches') : t('common.noModelsAvailable')}
          description={
            query.trim()
              ? t('agents.sessionList.tryDifferentSearch')
              : t('agentChat.modelPicker.noModelsDescription')
          }
          action={emptyStateAction}
        />
      )}
      {!isLoadingCatalog && rows.length > 0 && (
        // No wrapping View: react-native-screens honors the formSheet header
        // only when [header, scroll view] are the content's direct children,
        // so the list itself carries the sheet background.
        //
        // The bottom inset rides on the list's frame, not its content: a content
        // inset only cleared the end of the list, so a row at the viewport bottom
        // (the picker's last row) was drawn under the opaque Android navigation
        // bar. Ending the viewport above the bar is the same frame inset
        // `session-list-screen` uses for its FAB band.
        <FlashList<ModelPickerRow>
          nestedScrollEnabled
          ref={listRef}
          maintainVisibleContentPosition={{ disabled: true }}
          style={[
            listStyle,
            { backgroundColor: colors.background, marginBottom: bottom },
            sideInsetMarginStyle,
          ]}
          data={rows}
          ListHeaderComponent={
            allOptionsUnavailable ? (
              <EmptyState
                // The sheet's sections sit 21pt apart, and the state keeps
                // one section gap on each side of itself: below the search
                // field and above the first section header.
                className="mt-3 mb-6"
                icon={Info}
                placement="top"
                inset="gutter"
                compact
                title={t('agentChat.modelPicker.allUnavailableTitle')}
                description={t('agentChat.modelPicker.allUnavailableDescription')}
                // The state is not a dead end: the only surface that can make
                // these models pickable again holds the provider keys.
                action={
                  <StateAction
                    label={t('profile.providerKeys.add')}
                    icon={Plus}
                    onPress={() => {
                      // The slot is cleared when the sheet loses focus, so
                      // opening the key flow on top of it would come back to
                      // an expired picker: close the sheet with no pick, then
                      // open the provider-key flow from the chat surface.
                      cancelPicker();
                      router.push(providerKeyAddHref({ kind: 'personal' }));
                    }}
                  />
                }
              />
            ) : undefined
          }
          // FlashList stores its props during render. When React discards a
          // deferred search render, FlashList can keep that render's shorter
          // rows and then ask for a row past their end, so the row can be
          // undefined (Sentry KILO-APP-3K0). It indexes `data` without a bounds
          // check for `renderItem` too, which renders nothing for such a row.
          // The key and type fallbacks are the ones FlashList uses when these
          // callbacks are absent.
          keyExtractor={(item: ModelPickerRow | undefined, index) => item?.key ?? String(index)}
          getItemType={(item: ModelPickerRow | undefined) => item?.type}
          {...SEARCHABLE_PICKER_LIST_PROPS}
          renderItem={renderItem}
        />
      )}
    </PickerSheet>
  );
}
