/* eslint-disable max-lines -- the full-window sheet keeps its states and mutation wiring together. */
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, type TextInput, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Search } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { foldForSearch } from '@/i18n/fold-for-search';
import { modelLabelFromCatalogue } from '@/lib/auto-model-name';
import { useSaveOrgDefaultModel } from '@/lib/hooks/use-org-settings-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { type SurfaceFailure } from '@/lib/surface-feedback';
import { cn } from '@/lib/utils';

const ORG_AUTO_MODEL_ID = KILO_AUTO_MODEL_TIERS.organization.id;
const SKELETON_ROW_COUNT = 5;
const SHEET_SNAP_POINTS = ['100%'];
const listStyle = { flex: 1 } satisfies ViewStyle;

type DefaultModelOption = Readonly<{ id: string; name: string }>;

type DefaultModelFailure = SurfaceFailure & Readonly<{ kind: 'save-failed'; message: string }>;

function defaultModelFailureMessage(failure: DefaultModelFailure): string {
  return failure.message;
}

type DefaultModelSheetViewProps = Readonly<{
  options: readonly DefaultModelOption[];
  currentDefaultModel?: string | null;
  canEdit: boolean;
  isLoading?: boolean;
  isError?: boolean;
  onRetry?: () => void;
  onSave: (modelId: string) => void;
  onReset: () => void;
  onClose: () => void;
  saving?: boolean;
  statusMessage?: string | null;
}>;

/**
 * The default-model picker's body: the current default, a search field over the
 * organization's allowed models, the model rows and the save/reset actions.
 *
 * Organization Auto is never offered as a selectable row. When the organization
 * currently uses it, the sheet names it, explains that it is managed outside
 * this sheet, and disables both Save and Reset so the server's guard is never
 * reached.
 */
export function DefaultModelSheetView({
  options,
  currentDefaultModel = null,
  canEdit,
  isLoading = false,
  isError = false,
  onRetry,
  onSave,
  onReset,
  onClose,
  saving = false,
  statusMessage = null,
}: DefaultModelSheetViewProps) {
  const { t, i18n } = useTranslation();
  const insets = useSafeAreaInsets();
  const sideInsetStyle = useSideInsetStyle();
  const listRef = useRef<FlashListRef<DefaultModelOption>>(null);
  const searchInputRef = useRef<TextInput>(null);
  const [query, setQuery] = useState('');
  const isOrgAuto = currentDefaultModel === ORG_AUTO_MODEL_ID;
  const hasDefault = currentDefaultModel != null && currentDefaultModel !== '';
  const initialSelection =
    currentDefaultModel != null &&
    currentDefaultModel !== '' &&
    currentDefaultModel !== ORG_AUTO_MODEL_ID
      ? currentDefaultModel
      : '';
  const [selectedModelId, setSelectedModelId] = useState(initialSelection);

  useEffect(() => {
    setSelectedModelId(initialSelection);
  }, [initialSelection]);

  const selectableModels = useMemo(
    () => options.filter(model => model.id !== ORG_AUTO_MODEL_ID),
    [options]
  );
  const filteredModels = useMemo(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      return selectableModels;
    }
    const needle = trimmed.toLocaleLowerCase(i18n.language);
    const foldedNeedle = foldForSearch(trimmed);
    return selectableModels.filter(model => {
      const label = modelLabelFromCatalogue(options, model.id, model.name);
      return [label, model.name, model.id].some(
        value =>
          value.toLocaleLowerCase(i18n.language).includes(needle) ||
          (foldedNeedle !== '' && foldForSearch(value).includes(foldedNeedle))
      );
    });
  }, [selectableModels, options, query, i18n.language]);

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [query]);

  const currentDefaultLabel =
    currentDefaultModel != null && currentDefaultModel !== ''
      ? modelLabelFromCatalogue(options, currentDefaultModel)
      : t('organizationModelAccess.defaultModel.globalDefault');
  const canSave =
    canEdit &&
    !isOrgAuto &&
    !saving &&
    selectedModelId !== '' &&
    selectedModelId !== currentDefaultModel;
  const canReset = canEdit && !isOrgAuto && !saving && hasDefault;

  const renderItem = useCallback(
    ({ item, index }: { item: DefaultModelOption | undefined; index: number }) =>
      item ? (
        <ChoiceRow
          label={modelLabelFromCatalogue(options, item.id, item.name)}
          selected={selectedModelId === item.id}
          onPress={() => {
            setSelectedModelId(item.id);
            return true;
          }}
          disabled={!canEdit || saving || isOrgAuto}
          className={
            index === filteredModels.length - 1 ? undefined : 'border-b-[0.5px] border-hair-soft'
          }
        />
      ) : null,
    [options, selectedModelId, canEdit, saving, isOrgAuto, filteredModels.length]
  );

  let body: ReactNode = null;
  if (isLoading) {
    body = (
      <View>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} subtitle />
        ))}
      </View>
    );
  } else if (isError) {
    body = (
      <QueryError
        placement="top"
        variant="server"
        title={t('organizationModelAccess.defaultModel.loadError')}
        onRetry={onRetry}
      />
    );
  } else if (options.length === 0) {
    body = (
      <EmptyState
        placement="top"
        inset="gutter"
        icon={Search}
        title={t('organizationModelAccess.defaultModel.emptyTitle')}
        description={t('organizationModelAccess.defaultModel.emptyDescription')}
      />
    );
  } else if (filteredModels.length === 0) {
    body = (
      <EmptyState
        placement="top"
        inset="gutter"
        icon={Search}
        title={t('organizationModelAccess.defaultModel.noMatchesTitle')}
      />
    );
  } else {
    body = (
      <FlashList<DefaultModelOption>
        ref={listRef}
        style={listStyle}
        data={filteredModels}
        keyExtractor={(model: DefaultModelOption | undefined, index) => model?.id ?? String(index)}
        maintainVisibleContentPosition={{ disabled: true }}
        renderItem={renderItem}
        getItemType={() => 'model'}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <SheetHeader
        title={t('organizationModelAccess.defaultModel.title')}
        variant="close"
        doneLabel={t('common.close')}
        onDone={onClose}
        topInset="ios-page-sheet"
      />
      <View className="flex-1" style={sideInsetStyle}>
        <View className={cn(SCREEN_GUTTER_CLASS, 'gap-1 pt-3')}>
          <Text variant="caption">{t('organizationModelAccess.defaultModel.currentDefault')}</Text>
          <Text>{currentDefaultLabel}</Text>
        </View>
        {isOrgAuto ? (
          <View className={cn(SCREEN_GUTTER_CLASS, 'pt-2')}>
            <AccessibleStatus
              tone="status"
              message={t('organizationModelAccess.defaultModel.orgAutoNotice')}
              className="text-sm"
            />
          </View>
        ) : null}
        {canEdit ? null : (
          <View className={cn(SCREEN_GUTTER_CLASS, 'pt-2')}>
            <AccessibleStatus
              tone="status"
              message={t('organizationModelAccess.readOnly')}
              className="text-sm"
            />
          </View>
        )}
        {statusMessage === null ? null : (
          <View className={cn(SCREEN_GUTTER_CLASS, 'pt-2')}>
            <AccessibleStatus message={statusMessage} tone="error" className="text-sm" />
          </View>
        )}
        {isLoading || isError ? null : (
          <View className={cn(SCREEN_GUTTER_CLASS, 'pb-1 pt-2')}>
            <SearchField
              placeholder={t('organizationModelAccess.defaultModel.searchPlaceholder')}
              hasText={query !== ''}
              onChangeText={setQuery}
              onClear={() => {
                setQuery('');
              }}
              inputRef={searchInputRef}
            />
          </View>
        )}
        <View className="flex-1">{body}</View>
      </View>
      <View style={sideInsetStyle}>
        <View className={cn(SCREEN_GUTTER_CLASS, 'flex-row items-center gap-2 pb-4 pt-3')}>
          {hasDefault ? (
            <Button variant="outline" size="sm" disabled={!canReset} onPress={onReset}>
              <Text>{t('organizationModelAccess.defaultModel.reset')}</Text>
            </Button>
          ) : null}
          <View className="flex-1" />
          <Button
            size="sm"
            loading={saving}
            disabled={!canSave}
            onPress={() => {
              if (!canSave) {
                return;
              }
              onSave(selectedModelId);
            }}
          >
            <Text>{t('common.save')}</Text>
          </Button>
        </View>
      </View>
      <View style={{ height: insets.bottom }} className="bg-background" />
    </View>
  );
}

type DefaultModelSheetProps = Readonly<{
  visible: boolean;
  organizationId: string;
  currentDefaultModel?: string | null;
  options: readonly DefaultModelOption[];
  canEdit: boolean;
  canManageBilling?: boolean;
  onClose: () => void;
}>;

/**
 * The native full-window sheet around the default-model picker. The mutation
 * hook owns the toast, cache invalidation and audit-log reconciliation; this
 * wrapper only tracks the in-flight attempt and the inline failure line.
 */
export function DefaultModelSheet({
  visible,
  organizationId,
  currentDefaultModel = null,
  options,
  canEdit,
  canManageBilling = false,
  onClose,
}: DefaultModelSheetProps) {
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();
  const save = useSaveOrgDefaultModel(organizationId, canManageBilling);
  const { feedback, begin, clearWhere } = useSurfaceFeedback<DefaultModelFailure>();
  const failure = feedback.status === 'failed' ? feedback.failure : null;
  const failureMessage = failure === null ? null : defaultModelFailureMessage(failure);
  // Android expands the sheet over the status bar; iOS presents it below it.
  const topInsetStyle = { paddingTop: Platform.OS === 'ios' ? 0 : insets.top };

  useEffect(() => {
    if (visible) {
      clearWhere(() => true);
    }
  }, [visible, clearWhere]);

  const submit = async (defaultModel: string | null) => {
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    try {
      await save.mutateAsync({ organizationId, default_model: defaultModel });
      if (!attempt.owns()) {
        return;
      }
      attempt.succeed();
      onClose();
    } catch (error) {
      if (!attempt.owns()) {
        return;
      }
      attempt.fail({
        kind: 'save-failed',
        message: organizationErrorMessage(error, canManageBilling, 'absent'),
      });
    }
  };

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      snapPoints={SHEET_SNAP_POINTS}
      showHandle={false}
      contentOwnsTopInset
      dismissGestures={false}
      background={colors.background}
    >
      <View className="flex-1 bg-background" style={topInsetStyle}>
        <DefaultModelSheetView
          options={options}
          currentDefaultModel={currentDefaultModel}
          canEdit={canEdit}
          onSave={modelId => {
            void submit(modelId);
          }}
          onReset={() => {
            void submit(null);
          }}
          onClose={onClose}
          saving={save.isPending}
          statusMessage={failureMessage}
        />
      </View>
    </Sheet>
  );
}
