/* eslint-disable max-lines -- one sheet owns the picker states, search, and save feedback. */
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type TFunction } from 'i18next';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { SearchX, Settings2 } from '@/components/ui/icons';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { modelReferenceLabel } from '@/lib/model-display-name';
import {
  type DefaultModelOption,
  type DefaultModelSelection,
  defaultModelSelectionEquals,
  defaultModelUpdate,
  type DefaultModelUpdate,
  filterDefaultModelChoices,
  initialDefaultModelSelection,
  isOrganizationAutoModel,
} from '@/lib/organization/default-model';
import {
  matchesPreparedSearch,
  prepareSearchFields,
  prepareSearchQuery,
} from '@/lib/organization/model-access';
import { knownServerErrorMessage } from '@/lib/server-error-copy';

const MAX_MODEL_LIST_HEIGHT = 240;
const MIN_MODEL_LIST_HEIGHT = 120;
const MODEL_LIST_WINDOW_RESERVE = 520;
const EMPTY_MODEL_LIST_HEIGHT = 160;
const EMPTY_MODEL_LIST_WINDOW_RESERVE = 480;
const MIN_SHEET_SCROLL_HEIGHT = 120;
const SHEET_SCROLL_WINDOW_RESERVE = 180;
const ERROR_LIST_STYLE = { height: MAX_MODEL_LIST_HEIGHT, flex: 0 } satisfies ViewStyle;
const BOTTOM_CLEARANCE = 24;
const SKELETON_ROW_COUNT = 4;

type SaveFailure = Readonly<{ kind: 'save-failed'; message: string }>;

function defaultModelLabel(
  currentModel: string | undefined,
  models: readonly DefaultModelOption[],
  t: TFunction
): string {
  if (currentModel === undefined || currentModel === '') {
    return t('organizationModelAccess.defaultModelGlobal');
  }
  if (isOrganizationAutoModel(currentModel)) {
    return t('models.auto.organization');
  }
  return models.find(model => model.id === currentModel)?.name ?? modelReferenceLabel(currentModel);
}

export function DefaultModelRow({
  currentModel,
  models,
  canEdit,
  onPress,
}: Readonly<{
  currentModel: string | undefined;
  models: readonly DefaultModelOption[];
  canEdit: boolean;
  onPress: () => void;
}>) {
  const { t } = useTranslation();
  const value = defaultModelLabel(currentModel, models, t);
  return (
    <RowGroup>
      <ConfigureRow
        icon={Settings2}
        title={t('organizationModelAccess.defaultModel')}
        subtitle={value}
        onPress={canEdit ? onPress : undefined}
        testID="organization-default-model-row"
      />
    </RowGroup>
  );
}

export function DefaultModelSheet({
  visible,
  onClose,
  currentModel,
  models,
  loading,
  error: hasError,
  onRetry,
  isRetrying = false,
  canEdit,
  canManageBilling = false,
  onSave,
  initialSaved = false,
}: Readonly<{
  visible: boolean;
  onClose: () => void;
  currentModel: string | undefined;
  models: readonly DefaultModelOption[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  isRetrying?: boolean;
  /** Only organization owners and admins may commit a default-model change. */
  canEdit: boolean;
  canManageBilling?: boolean;
  onSave: (update: DefaultModelUpdate) => Promise<void>;
  initialSaved?: boolean;
}>) {
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { feedback, begin, clearWhere } = useSurfaceFeedback<SaveFailure>();
  const [selection, setSelection] = useState<DefaultModelSelection>(() =>
    initialDefaultModelSelection(currentModel)
  );
  const [savedSelection, setSavedSelection] = useState<DefaultModelSelection>(null);
  const [search, setSearch] = useState('');
  const wasVisibleRef = useRef(visible);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (visible && !wasVisible) {
      setSelection(initialDefaultModelSelection(currentModel));
      setSavedSelection(null);
      setSearch('');
      clearWhere(() => true);
    }
  }, [clearWhere, currentModel, visible]);

  useEffect(() => {
    if (!initialSaved || !visible) {
      return;
    }
    setSavedSelection(initialDefaultModelSelection(currentModel));
    const attempt = begin();
    if (attempt !== null) {
      attempt.succeed();
    }
  }, [begin, currentModel, initialSaved, visible]);

  const choices = useMemo(() => filterDefaultModelChoices(models), [models]);
  const searchable = useMemo(
    () =>
      choices.map(model => ({
        model,
        fields: prepareSearchFields([model.name, model.id]),
      })),
    [choices]
  );
  const searchQuery = useMemo(() => prepareSearchQuery(search), [search]);
  const shown = useMemo(
    () =>
      searchable
        .filter(row => matchesPreparedSearch(row.fields, searchQuery))
        .map(row => row.model),
    [searchQuery, searchable]
  );

  const currentSelection = initialDefaultModelSelection(currentModel);
  const dirty = selection !== null && !defaultModelSelectionEquals(selection, currentSelection);
  const saved =
    selection !== null &&
    savedSelection !== null &&
    defaultModelSelectionEquals(selection, savedSelection);
  const saving = feedback.status === 'pending';
  const modelListHeight = Math.min(
    MAX_MODEL_LIST_HEIGHT,
    Math.max(MIN_MODEL_LIST_HEIGHT, windowHeight - MODEL_LIST_WINDOW_RESERVE)
  );
  const emptyListHeight = Math.min(
    MAX_MODEL_LIST_HEIGHT,
    Math.max(EMPTY_MODEL_LIST_HEIGHT, windowHeight - EMPTY_MODEL_LIST_WINDOW_RESERVE)
  );
  const modelListStyle = { height: modelListHeight, flex: 0 } satisfies ViewStyle;
  const emptyListStyle = { height: emptyListHeight, flex: 0 } satisfies ViewStyle;
  const scrollMaxHeight = Math.max(
    MIN_SHEET_SCROLL_HEIGHT,
    windowHeight - insets.top - insets.bottom - SHEET_SCROLL_WINDOW_RESERVE
  );
  const scrollStyle = { maxHeight: scrollMaxHeight } satisfies ViewStyle;
  const bottomClearance = Math.max(insets.bottom, BOTTOM_CLEARANCE);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<DefaultModelOption>) => (
      <RowGroupItem
        position={rowGroupPosition({ first: index === 0, last: index === shown.length - 1 })}
      >
        <ChoiceRow
          label={item.name}
          description={item.id === item.name ? undefined : item.id}
          selected={selection?.kind === 'specific' && selection.modelId === item.id}
          disabled={!canEdit || saving}
          testID={`default-model-option-${item.id}`}
          onPress={() => {
            if (!canEdit || saving) {
              return false;
            }
            clearWhere(() => true);
            setSavedSelection(null);
            setSelection({ kind: 'specific', modelId: item.id });
            return true;
          }}
        />
      </RowGroupItem>
    ),
    [canEdit, clearWhere, saving, selection, shown.length]
  );

  const submit = async () => {
    if (!canEdit || selection === null || !dirty || saved || saving || loading || hasError) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    try {
      await onSave(defaultModelUpdate(selection));
      if (!attempt.owns()) {
        return;
      }
      attempt.succeed();
      setSavedSelection(selection);
    } catch (error) {
      if (!attempt.owns()) {
        return;
      }
      attempt.fail({
        kind: 'save-failed',
        message:
          knownServerErrorMessage(error, canManageBilling, 'absent') ??
          t('organizationGuardrails.statusFailed'),
      });
    }
  };

  let statusMessage: string | null = null;
  let statusTone: 'status' | 'error' = 'status';
  if (feedback.status === 'succeeded' && saved) {
    statusMessage = t('organizationModelAccess.defaultModelSaved');
  } else if (feedback.status === 'failed') {
    statusMessage = feedback.failure.message;
    statusTone = 'error';
  }

  let content: ReactNode = null;
  if (loading) {
    content = (
      <RowGroup>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} rowFrame subtitle />
        ))}
      </RowGroup>
    );
  } else if (hasError) {
    content = (
      <View style={ERROR_LIST_STYLE}>
        <QueryError
          message={t('organizationModelAccess.loadError')}
          onRetry={onRetry}
          isRetrying={isRetrying}
        />
      </View>
    );
  } else {
    let modelList: ReactNode = null;
    if (choices.length === 0) {
      modelList = (
        <View style={emptyListStyle}>
          <EmptyState
            icon={Settings2}
            title={t('common.noModelsAvailable')}
            description={t('organizationModelAccess.defaultModelEmptyDescription')}
            placement="center"
            inset="none"
          />
        </View>
      );
    } else if (shown.length === 0) {
      modelList = (
        <View style={emptyListStyle}>
          <EmptyState
            icon={SearchX}
            title={t('organizationModelAccess.modelsEmpty')}
            placement="center"
            inset="none"
          />
        </View>
      );
    } else {
      modelList = (
        <FlashList
          data={shown}
          keyExtractor={model => model.id}
          renderItem={renderItem}
          style={modelListStyle}
          keyboardShouldPersistTaps="handled"
        />
      );
    }
    content = (
      <>
        <Text variant="muted">{t('organizationModelAccess.defaultModelDescription')}</Text>
        {isOrganizationAutoModel(currentModel) ? (
          <Text className="text-sm text-foreground">
            {t('organizationModelAccess.defaultModelOrganizationAutoNotice')}
          </Text>
        ) : null}
        {choices.length > 0 ? (
          <SearchField
            defaultValue={search}
            placeholder={t('common.searchModels')}
            hasText={search !== ''}
            onChangeText={setSearch}
          />
        ) : null}
        <RowGroup>
          <ChoiceRow
            label={t('organizationModelAccess.defaultModelGlobal')}
            selected={selection?.kind === 'global'}
            disabled={!canEdit || saving}
            testID="default-model-option-global"
            onPress={() => {
              if (!canEdit || saving) {
                return false;
              }
              clearWhere(() => true);
              setSavedSelection(null);
              setSelection({ kind: 'global' });
              return true;
            }}
          />
        </RowGroup>
        {modelList}
        <View className="min-h-5 justify-center">
          <AccessibleStatus message={statusMessage} tone={statusTone} className="text-sm" />
        </View>
      </>
    );
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissGestures={false}
      onRequestDismiss={() => feedback.status !== 'pending'}
    >
      <SheetHeader
        title={t('organizationModelAccess.defaultModel')}
        onDone={onClose}
        variant="close"
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
        disabled={saving}
      />
      <ScrollView
        style={scrollStyle}
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
      >
        {content}
      </ScrollView>
      {!loading && !hasError ? (
        <View className="px-4 pt-6">
          <Button
            loading={saving}
            disabled={!canEdit || !dirty || saved || saving}
            onPress={() => void submit()}
          >
            <Text>{t('common.save')}</Text>
          </Button>
        </View>
      ) : null}
      <View style={{ height: bottomClearance }} />
    </Sheet>
  );
}
