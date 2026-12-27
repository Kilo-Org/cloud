/* eslint-disable max-lines -- the model access field and the sheet own the four catalog states, both policy lists and the connected queries */
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import {
  canonicalOrgGroupModelAccessDraft,
  type OrgGroupModelAccessDraft,
  type OrgGroupModelAccessMode,
  selectGroupModelAccessSheetState,
} from '@/components/organization/org-group-form-model';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { SearchX, SlidersHorizontal } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useOrgModelCatalog, useProviderDisplayNames } from '@/lib/hooks/use-org-settings-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type CatalogModel,
  matchesPreparedSearch,
  type ModelAccessDraft,
  type ModelRow,
  modelRowNote,
  modelRows,
  prepareSearchFields,
  prepareSearchQuery,
  providerRows,
  toggleModel,
  toggleProvider,
} from '@/lib/organization/model-access';
import { cn } from '@/lib/utils';

type SheetTab = 'models' | 'providers';

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;
const SHEET_SNAP_POINTS = ['85%'];
const SHEET_LIST_STYLE = { flex: 1 } as const;
const MODEL_ACCESS_OPTIONS: readonly Readonly<{
  value: OrgGroupModelAccessMode;
  labelKey: string;
}>[] = [
  { value: 'default', labelKey: 'cloudAgent.triggers.profileDefaults' },
  { value: 'all', labelKey: 'common.allModels' },
  { value: 'none', labelKey: 'organization.groups.modelAccessNone' },
  { value: 'selected', labelKey: 'organization.groups.modelAccessSelected' },
];

function sheetDraft(value: OrgGroupModelAccessDraft): ModelAccessDraft {
  const canonical = canonicalOrgGroupModelAccessDraft(value);
  return {
    modelAllowList: canonical.modelAllowList,
    providerAllowList: canonical.providerAllowList,
  };
}

type GroupModelAccessFieldProps = Readonly<{
  value: OrgGroupModelAccessDraft;
  onChange: (next: OrgGroupModelAccessDraft) => void;
  onOpenSheet: () => void;
  disabled?: boolean;
}>;

/**
 * The group form's model access mode selector and, while a selected policy is
 * active, the summary row that opens the Models/Providers sheet.
 */
export function GroupModelAccessField({
  value,
  onChange,
  onOpenSheet,
  disabled = false,
}: GroupModelAccessFieldProps) {
  const { t } = useTranslation();
  const canonical = canonicalOrgGroupModelAccessDraft(value);
  return (
    <View className="gap-2">
      <FormFieldLabel label={t('organization.groups.modelAccessLabel')} />
      <RadioGroup label={t('organization.groups.modelAccessLabel')}>
        <RowGroup>
          {MODEL_ACCESS_OPTIONS.map(option => (
            <ChoiceRow
              key={option.value}
              label={t(option.labelKey)}
              selected={value.mode === option.value}
              onPress={() => {
                onChange({ ...value, mode: option.value });
              }}
              disabled={disabled}
            />
          ))}
        </RowGroup>
      </RadioGroup>
      {value.mode === 'selected' ? (
        <RowGroup>
          <ConfigureRow
            icon={SlidersHorizontal}
            title={t('organization.groups.modelAccessChoose')}
            subtitle={t('organization.groups.modelAccessSummary', {
              modelCount: canonical.modelAllowList.length,
              providerCount: canonical.providerAllowList.length,
            })}
            onPress={onOpenSheet}
            disabled={disabled}
          />
        </RowGroup>
      ) : null}
    </View>
  );
}

type GroupModelAccessSheetQuery = Readonly<{
  isPending: boolean;
  isError: boolean;
  hasData: boolean;
  isFetching: boolean;
}>;

type GroupModelAccessSheetViewProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  initial: OrgGroupModelAccessDraft;
  onApply: (next: OrgGroupModelAccessDraft) => void;
  models: readonly CatalogModel[];
  providerNames: Readonly<Record<string, string>>;
  query: GroupModelAccessSheetQuery;
  onRetry: () => void;
}>;

type GroupModelAccessSheetControlsProps = Readonly<{
  tab: SheetTab;
  onTabChange: (next: SheetTab) => void;
  search: string;
  onSearchChange: (next: string) => void;
  searchPlaceholder: string;
  selectedOnly: boolean;
  onSelectedOnlyChange: (next: boolean) => void;
}>;

/**
 * The sheet's intro, Models/Providers switch, search field and "Selected only"
 * filter. Kept as its own component so the inner Views sit deep enough under
 * the sheet's presented surface that the gate measures them from the sheet
 * body's full-width gutter column.
 */
function GroupModelAccessSheetControls({
  tab,
  onTabChange,
  search,
  onSearchChange,
  searchPlaceholder,
  selectedOnly,
  onSelectedOnlyChange,
}: GroupModelAccessSheetControlsProps) {
  const { t } = useTranslation();
  return (
    <>
      <Text variant="muted">{t('organization.groups.modelAccessDescription')}</Text>
      <View className="gap-3">
        <SegmentedControl<SheetTab>
          options={[
            { value: 'models', label: t('organizationModelAccess.tabModels') },
            { value: 'providers', label: t('organizationModelAccess.tabProviders') },
          ]}
          value={tab}
          onChange={onTabChange}
          accessibilityLabel={t('organization.groups.modelAccessLabel')}
        />
        <View className="flex-row items-center gap-2">
          <SearchField
            className="flex-1"
            placeholder={searchPlaceholder}
            hasText={search !== ''}
            onChangeText={onSearchChange}
          />
          <FilterChip
            selected={selectedOnly}
            label={t('organization.groups.modelAccessSelectedOnly')}
            onPress={() => {
              onSelectedOnlyChange(!selectedOnly);
            }}
          />
        </View>
      </View>
    </>
  );
}

/**
 * The sheet's visual surface and four catalog states. Kept separate from the
 * connected wrapper so the design-gate fixture renders the same sheet code
 * against fixed catalog states instead of a live backend.
 */
export function GroupModelAccessSheetView({
  visible,
  onClose,
  initial,
  onApply,
  models,
  providerNames,
  query,
  onRetry,
}: GroupModelAccessSheetViewProps) {
  const { t } = useTranslation();
  const [presented, setPresented] = useState(visible);
  const [tab, setTab] = useState<SheetTab>('models');
  const [draft, setDraft] = useState<ModelAccessDraft>(() => sheetDraft(initial));
  const [search, setSearch] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);

  useEffect(() => {
    if (visible) {
      setPresented(true);
    }
  }, [visible]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setTab('models');
    setDraft(sheetDraft(initial));
    setSearch('');
    setSelectedOnly(false);
    // Reset only when the sheet opens; parent renders pass a fresh initial object.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on the open edge only
  }, [visible]);

  const allModelRows = useMemo(
    () => modelRows({ catalog: models, available: [], configuredIds: draft.modelAllowList }),
    [draft.modelAllowList, models]
  );
  const allProviderSlugs = useMemo(
    () =>
      providerRows({
        catalog: models,
        available: [],
        savedAllowList: draft.providerAllowList,
      }),
    [draft.providerAllowList, models]
  );
  const rowCount = allModelRows.length + allProviderSlugs.length;
  const sheetState = selectGroupModelAccessSheetState(query, rowCount);
  const enabledModelIds = useMemo(() => new Set(draft.modelAllowList), [draft.modelAllowList]);
  const enabledProviderSlugs = useMemo(
    () => new Set(draft.providerAllowList),
    [draft.providerAllowList]
  );
  const searchQuery = useMemo(() => prepareSearchQuery(search), [search]);
  const searchableModels = useMemo(
    () =>
      allModelRows.map(model => ({
        model,
        fields: prepareSearchFields([model.name, model.id]),
      })),
    [allModelRows]
  );
  const shownModels = useMemo(
    () =>
      searchableModels
        .filter(
          ({ model, fields }) =>
            matchesPreparedSearch(fields, searchQuery) &&
            (!selectedOnly || (!model.exempt && enabledModelIds.has(model.id)))
        )
        .map(({ model }) => model),
    [enabledModelIds, searchQuery, searchableModels, selectedOnly]
  );
  const searchableProviders = useMemo(
    () =>
      allProviderSlugs.map(slug => ({
        slug,
        fields: prepareSearchFields([slug, providerNames[slug]]),
      })),
    [allProviderSlugs, providerNames]
  );
  const shownProviders = useMemo(
    () =>
      searchableProviders
        .filter(
          ({ slug, fields }) =>
            matchesPreparedSearch(fields, searchQuery) &&
            (!selectedOnly || enabledProviderSlugs.has(slug))
        )
        .map(({ slug }) => slug),
    [enabledProviderSlugs, searchQuery, searchableProviders, selectedOnly]
  );

  const renderModelItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ModelRow>) => (
      <RowGroupItem
        position={rowGroupPosition({
          first: index === 0,
          last: index === shownModels.length - 1,
        })}
      >
        <PreferenceRow
          title={item.name}
          subtitle={item.id === item.name ? undefined : item.id}
          note={modelRowNote(item, t)}
          value={item.exempt === true || enabledModelIds.has(item.id)}
          disabled={item.exempt === true}
          onValueChange={next => {
            if (item.exempt !== true) {
              setDraft(current => toggleModel(current, item.id, next));
            }
          }}
        />
      </RowGroupItem>
    ),
    [enabledModelIds, shownModels.length, t]
  );
  const renderProviderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<string>) => {
      const answer = providerNames[item];
      const name = answer === undefined || answer.trim() === '' ? undefined : answer;
      return (
        <RowGroupItem
          position={rowGroupPosition({
            first: index === 0,
            last: index === shownProviders.length - 1,
          })}
        >
          <PreferenceRow
            title={name ?? item}
            value={enabledProviderSlugs.has(item)}
            disabled={false}
            onValueChange={next => {
              setDraft(current => toggleProvider(current, item, next));
            }}
          />
        </RowGroupItem>
      );
    },
    [enabledProviderSlugs, providerNames, shownProviders.length]
  );
  const modelKeyExtractor = useCallback(
    (model: ModelRow | undefined, index: number) => model?.id ?? String(index),
    []
  );
  const providerKeyExtractor = useCallback(
    (slug: string | undefined, index: number) => slug ?? String(index),
    []
  );

  const searchPlaceholder =
    tab === 'models' ? t('common.searchModels') : t('profile.providerKeys.searchProviders');
  const hasSearch = search.trim() !== '' || selectedOnly;
  let emptyTitle = '';
  if (tab === 'models') {
    emptyTitle = hasSearch
      ? t('organizationModelAccess.modelsEmpty')
      : t('organization.groups.modelAccessEmpty');
  } else {
    emptyTitle = hasSearch
      ? t('organizationModelAccess.providersEmpty')
      : t('organization.groups.modelAccessProvidersEmpty');
  }

  let body: ReactNode = null;
  if (sheetState === 'loading') {
    body = (
      <ScrollView className="flex-1" nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <RowGroup>
          {SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} trailing="switch" />
          ))}
        </RowGroup>
      </ScrollView>
    );
  } else if (sheetState === 'error') {
    body = (
      <View className="flex-1 justify-center">
        <QueryError
          variant="neutral"
          message={t('organizationModelAccess.loadError')}
          onRetry={onRetry}
          isRetrying={query.isFetching}
          placement="top"
          compact
        />
      </View>
    );
  } else {
    const empty = (
      <View className="flex-1 justify-center">
        <EmptyState icon={SearchX} title={emptyTitle} placement="top" compact />
      </View>
    );
    if (tab === 'models') {
      body =
        shownModels.length === 0 ? (
          empty
        ) : (
          <FlashList<ModelRow>
            data={shownModels}
            keyExtractor={modelKeyExtractor}
            renderItem={renderModelItem}
            style={SHEET_LIST_STYLE}
            keyboardShouldPersistTaps="handled"
          />
        );
    } else {
      body =
        shownProviders.length === 0 ? (
          empty
        ) : (
          <FlashList<string>
            data={shownProviders}
            keyExtractor={providerKeyExtractor}
            renderItem={renderProviderItem}
            style={SHEET_LIST_STYLE}
            keyboardShouldPersistTaps="handled"
          />
        );
    }
  }

  const apply = () => {
    onApply(
      canonicalOrgGroupModelAccessDraft({
        mode: 'selected',
        modelAllowList: draft.modelAllowList,
        providerAllowList: draft.providerAllowList,
      })
    );
    onClose();
  };

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        setPresented(false);
      }}
      snapPoints={SHEET_SNAP_POINTS}
      dismissGestures={false}
    >
      {visible || presented ? (
        <View className="flex-1">
          <SheetHeader
            title={t('organization.groups.modelAccessLabel')}
            onDone={apply}
            onCancel={onClose}
            doneLabel={t('common.apply')}
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
          />
          <View className={cn(SCREEN_BODY_CLASS, 'min-h-0 flex-1 pb-6')}>
            <GroupModelAccessSheetControls
              tab={tab}
              onTabChange={nextTab => {
                setTab(nextTab);
                setSearch('');
                setSelectedOnly(false);
              }}
              search={search}
              onSearchChange={setSearch}
              searchPlaceholder={searchPlaceholder}
              selectedOnly={selectedOnly}
              onSelectedOnlyChange={setSelectedOnly}
            />
            {body}
          </View>
        </View>
      ) : null}
    </Sheet>
  );
}

type GroupModelAccessSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  initial: OrgGroupModelAccessDraft;
  onApply: (next: OrgGroupModelAccessDraft) => void;
}>;

/** Connected model access sheet: fetches the live catalog and provider names while open. */
export function GroupModelAccessSheet({
  visible,
  onClose,
  initial,
  onApply,
}: GroupModelAccessSheetProps) {
  const catalog = useOrgModelCatalog(visible);
  const providerNameRows = useProviderDisplayNames(visible);
  const providerNames = useMemo<Readonly<Record<string, string>>>(
    () =>
      Object.fromEntries(
        (providerNameRows.data ?? []).map(row => [row.slug, row.displayName] as const)
      ),
    [providerNameRows.data]
  );
  const onRetry = () => {
    void catalog.refetch();
    void providerNameRows.refetch();
  };
  return (
    <GroupModelAccessSheetView
      visible={visible}
      onClose={onClose}
      initial={initial}
      onApply={onApply}
      models={catalog.data ?? []}
      providerNames={providerNames}
      query={{
        isPending: catalog.isPending,
        isError: catalog.isError,
        hasData: catalog.data !== undefined,
        isFetching: catalog.isFetching,
      }}
      onRetry={onRetry}
    />
  );
}
