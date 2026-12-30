/* eslint-disable max-lines -- one editor owns the mode choice, both allow-list tabs and their search/filter states. */
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { FieldSelect } from '@/components/ui/field-select';
import { MenuSheet } from '@/components/ui/menu-sheet';
import {
  catalogModelRows,
  catalogProviderRows,
  type GroupModelAccessDraft,
  type GroupModelAccessMode,
  isVirtualProviderAlone,
  type ModelAccessCatalog,
  type ModelAccessModelRow,
  type ModelAccessProviderRow,
  normalizeModelAllowList,
  normalizeProviderAllowList,
  toggleGroupModelAllowList,
  toggleGroupProviderAllowList,
  unlistedSelectionCounts,
} from '@/components/organization/group-model-access-model';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { QueryError } from '@/components/query-error';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { SearchX } from '@/components/ui/icons';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useOrgGroupPolicyEditorData } from '@/lib/hooks/use-org-groups-queries';

const MAX_LIST_HEIGHT = 320;
const ROW_HEIGHT = 64;

function inlineListStyle(rowCount: number): ViewStyle {
  return {
    flex: 0,
    height: Math.min(MAX_LIST_HEIGHT, Math.max(rowCount, 1) * ROW_HEIGHT),
  };
}

type AccessTab = 'models' | 'providers';

type GroupModelAccessEditorViewProps = Readonly<{
  target: 'default' | 'group';
  draft: GroupModelAccessDraft;
  onChangeDraft: (draft: GroupModelAccessDraft) => void;
  disabled?: boolean;
  showDescription?: boolean;
  catalog: ModelAccessCatalog | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isRetrying: boolean;
  onRetry: () => void;
}>;

function matchesSearch(search: string, ...values: readonly string[]): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (needle.length === 0) {
    return true;
  }
  return values.some(value => value.toLocaleLowerCase().includes(needle));
}

/**
 * The model-access policy controls: the mode choice and, for a custom
 * selection, the searchable and filterable Models and Providers allow-lists.
 * Presentational so the design-gate fixture can render each state directly.
 */
export function GroupModelAccessEditorView({
  target,
  draft,
  onChangeDraft,
  disabled = false,
  showDescription = true,
  catalog,
  isPending,
  isError,
  error,
  isRetrying,
  onRetry,
}: GroupModelAccessEditorViewProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<AccessTab>('models');
  const [modePickerOpen, setModePickerOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [providerSearch, setProviderSearch] = useState('');
  const [modelsSelectedOnly, setModelsSelectedOnly] = useState(false);
  const [providersSelectedOnly, setProvidersSelectedOnly] = useState(false);

  const modelRows = useMemo(
    () => (catalog === undefined ? [] : catalogModelRows(catalog)),
    [catalog]
  );
  const providerRows = useMemo(
    () => (catalog === undefined ? [] : catalogProviderRows(catalog)),
    [catalog]
  );
  const selectedModels = useMemo(
    () => new Set(normalizeModelAllowList(draft.modelAllowList)),
    [draft.modelAllowList]
  );
  const selectedProviders = useMemo(
    () => new Set(normalizeProviderAllowList(draft.providerAllowList)),
    [draft.providerAllowList]
  );
  const filteredModels = useMemo(
    () =>
      modelRows.filter(
        row =>
          matchesSearch(modelSearch, row.name, row.id) &&
          (!modelsSelectedOnly || selectedModels.has(row.id))
      ),
    [modelRows, modelSearch, modelsSelectedOnly, selectedModels]
  );
  const filteredProviders = useMemo(
    () =>
      providerRows.filter(
        row =>
          matchesSearch(providerSearch, row.name, row.slug) &&
          (!providersSelectedOnly || selectedProviders.has(row.slug))
      ),
    [providerRows, providerSearch, providersSelectedOnly, selectedProviders]
  );

  const modeOptions: readonly { value: GroupModelAccessMode; label: string }[] = [
    {
      value: 'default',
      label: t(
        target === 'default'
          ? 'organization.groups.modelAccessModeDefaultDefault'
          : 'organization.groups.modelAccessModeDefaultGroup'
      ),
    },
    { value: 'all', label: t('organization.groups.modelAccessModeAll') },
    {
      value: 'none',
      label: t(
        target === 'default'
          ? 'organization.groups.modelAccessModeNoneDefault'
          : 'organization.groups.modelAccessModeNoneGroup'
      ),
    },
    { value: 'selected', label: t('organization.groups.modelAccessModeSelected') },
  ];
  const selectedModeLabel = modeOptions.find(option => option.value === draft.mode)?.label ?? '';

  const renderModel = useCallback(
    ({ item, index }: ListRenderItemInfo<ModelAccessModelRow>) => (
      <RowGroupItem
        position={rowGroupPosition({
          first: index === 0,
          last: index === filteredModels.length - 1,
        })}
      >
        <ChoiceRow
          multi
          label={item.name}
          description={item.name === item.id ? undefined : item.id}
          selected={selectedModels.has(item.id)}
          disabled={disabled}
          onPress={() => {
            onChangeDraft(toggleGroupModelAllowList(draft, item.id, !selectedModels.has(item.id)));
          }}
        />
      </RowGroupItem>
    ),
    [disabled, draft, filteredModels.length, onChangeDraft, selectedModels]
  );

  const renderProvider = useCallback(
    ({ item, index }: ListRenderItemInfo<ModelAccessProviderRow>) => (
      <RowGroupItem
        position={rowGroupPosition({
          first: index === 0,
          last: index === filteredProviders.length - 1,
        })}
      >
        <ChoiceRow
          multi
          label={item.name}
          description={item.name === item.slug ? undefined : item.slug}
          selected={selectedProviders.has(item.slug)}
          disabled={disabled}
          onPress={() => {
            onChangeDraft(
              toggleGroupProviderAllowList(draft, item.slug, !selectedProviders.has(item.slug))
            );
          }}
        />
      </RowGroupItem>
    ),
    [disabled, draft, filteredProviders.length, onChangeDraft, selectedProviders]
  );

  const unlisted =
    catalog === undefined ? { models: 0, providers: 0 } : unlistedSelectionCounts(draft, catalog);
  const virtualProviderAlone =
    draft.mode === 'selected' && isVirtualProviderAlone(draft.providerAllowList);

  let listPanel: ReactNode = null;
  if (isPending && catalog === undefined) {
    listPanel = (
      <View className="gap-3">
        <Skeleton className="h-11 rounded-md bg-muted-soft" />
        <View className="gap-0">
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
        </View>
      </View>
    );
  } else if (isError && catalog === undefined) {
    listPanel = (
      <QueryError
        compact
        placement="static"
        variant={selectOrgListErrorView(error).variant}
        title={t('organizationModelAccess.loadError')}
        onRetry={selectOrgListErrorView(error).showRetry ? onRetry : undefined}
        isRetrying={isRetrying}
      />
    );
  } else if (tab === 'models') {
    listPanel = (
      <>
        <SearchField
          defaultValue={modelSearch}
          placeholder={t('common.searchModels')}
          hasText={modelSearch !== ''}
          onChangeText={setModelSearch}
        />
        <View className="flex-row flex-wrap items-center gap-2">
          <FilterChip
            label={t('organization.groups.modelAccessSelectedOnly')}
            selected={modelsSelectedOnly}
            disabled={disabled}
            onPress={() => {
              setModelsSelectedOnly(current => !current);
            }}
          />
        </View>
        {filteredModels.length === 0 ? (
          <EmptyState
            compact
            placement="static"
            align="start"
            inset="none"
            icon={SearchX}
            title={t(
              modelRows.length === 0
                ? 'organization.groups.modelAccessCatalogEmpty'
                : 'organizationModelAccess.modelsEmpty'
            )}
          />
        ) : (
          <FlashList
            data={filteredModels}
            keyExtractor={row => row.id}
            renderItem={renderModel}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            style={inlineListStyle(filteredModels.length)}
          />
        )}
      </>
    );
  } else {
    listPanel = (
      <>
        {virtualProviderAlone ? (
          <Text className="text-warn">{t('organization.groups.modelAccessVirtualOnly')}</Text>
        ) : null}
        <SearchField
          defaultValue={providerSearch}
          placeholder={t('profile.providerKeys.searchProviders')}
          hasText={providerSearch !== ''}
          onChangeText={setProviderSearch}
        />
        <View className="flex-row flex-wrap items-center gap-2">
          <FilterChip
            label={t('organization.groups.modelAccessSelectedOnly')}
            selected={providersSelectedOnly}
            disabled={disabled}
            onPress={() => {
              setProvidersSelectedOnly(current => !current);
            }}
          />
        </View>
        {filteredProviders.length === 0 ? (
          <EmptyState
            compact
            placement="static"
            align="start"
            inset="none"
            icon={SearchX}
            title={t(
              providerRows.length === 0
                ? 'organization.groups.modelAccessCatalogEmpty'
                : 'organizationModelAccess.providersEmpty'
            )}
          />
        ) : (
          <FlashList
            data={filteredProviders}
            keyExtractor={row => row.slug}
            renderItem={renderProvider}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            style={inlineListStyle(filteredProviders.length)}
          />
        )}
      </>
    );
  }

  return (
    <View className="gap-3">
      {showDescription ? (
        <Text variant="muted">
          {t(
            target === 'default'
              ? 'organization.groups.modelAccessDescriptionDefault'
              : 'organization.groups.modelAccessDescriptionGroup'
          )}
        </Text>
      ) : null}
      <View className="gap-1.5">
        <FieldSelect
          label={t('organization.groups.modelAccessModeLabel')}
          value={selectedModeLabel}
          onPress={() => {
            if (!disabled) {
              setModePickerOpen(true);
            }
          }}
          disabled={disabled}
        />
        <MenuSheet
          visible={modePickerOpen}
          title={t('organization.groups.modelAccessModeLabel')}
          options={modeOptions.map(option => ({
            label: option.label,
            selected: option.value === draft.mode,
          }))}
          cancelLabel={t('common.cancel')}
          onSelect={index => {
            setModePickerOpen(false);
            const next = modeOptions[index];
            if (next !== undefined && next.value !== draft.mode) {
              onChangeDraft({ ...draft, mode: next.value });
            }
          }}
          onClose={() => {
            setModePickerOpen(false);
          }}
        />
      </View>
      {draft.mode !== 'selected' ? null : (
        <>
          {unlisted.models > 0 ? (
            <Text variant="caption">
              {t('organization.groups.modelAccessUnlistedModels', {
                displayCount: String(unlisted.models),
                count: unlisted.models,
              })}
            </Text>
          ) : null}
          {unlisted.providers > 0 ? (
            <Text variant="caption">
              {t('organization.groups.modelAccessUnlistedProviders', {
                displayCount: String(unlisted.providers),
                count: unlisted.providers,
              })}
            </Text>
          ) : null}
          <SegmentedControl
            options={[
              { value: 'models', label: t('organizationModelAccess.tabModels') },
              { value: 'providers', label: t('organizationModelAccess.tabProviders') },
            ]}
            value={tab}
            onChange={setTab}
            accessibilityLabel={t('organization.groups.modelAccessLabel')}
            semantics="tabs"
          />
          {listPanel}
          <Text variant="caption">{t('organization.groups.modelAccessByokNotice')}</Text>
        </>
      )}
    </View>
  );
}

/** The group form or default-policy editor wired to the organization's model catalog. */
export function GroupModelAccessEditor({
  organizationId,
  target,
  draft,
  onChangeDraft,
  disabled = false,
}: Readonly<{
  organizationId: string;
  target: 'default' | 'group';
  draft: GroupModelAccessDraft;
  onChangeDraft: (draft: GroupModelAccessDraft) => void;
  disabled?: boolean;
}>) {
  const query = useOrgGroupPolicyEditorData(organizationId, draft.mode === 'selected');
  return (
    <GroupModelAccessEditorView
      target={target}
      draft={draft}
      onChangeDraft={onChangeDraft}
      disabled={disabled}
      catalog={query.data?.catalog}
      isPending={query.isPending}
      isError={query.isError}
      error={query.error}
      isRetrying={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
    />
  );
}
