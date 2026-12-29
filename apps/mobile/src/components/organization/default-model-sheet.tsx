import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { PackageSearch } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useConfigureOrgDefaultBehavior } from '@/lib/hooks/use-org-settings-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type DefaultModelCandidate,
  defaultModelOptions,
  isOrganizationAutoModelId,
} from '@/lib/organization/model-details';

const SKELETON_ROWS = [0, 1, 2] as const;

type DefaultModelSheetPhase = 'loading' | 'error' | 'ready';

type DefaultModelSheetViewProps = Readonly<{
  visible: boolean;
  currentDefaultModel?: string;
  candidates: readonly DefaultModelCandidate[];
  phase: DefaultModelSheetPhase;
  selectedModel: string;
  canEdit: boolean;
  saving: boolean;
  onSelectModel: (modelId: string) => void;
  onSave: () => void;
  onReset: () => void;
  onRetry?: () => void;
  onClose: () => void;
}>;

/** Presentational default-model sheet, also used by the design-gate fixture. */
export function DefaultModelSheetView({
  visible,
  currentDefaultModel,
  candidates,
  phase,
  selectedModel,
  canEdit,
  saving,
  onSelectModel,
  onSave,
  onReset,
  onRetry,
  onClose,
}: DefaultModelSheetViewProps) {
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  const bodyMaxHeight = Math.round(height * 0.62);

  let body: ReactNode = null;
  if (phase === 'loading') {
    body = (
      <RowGroup>
        {SKELETON_ROWS.map(index => (
          <RowSkeleton key={index} lines={2} trailingControl />
        ))}
      </RowGroup>
    );
  } else if (phase === 'error') {
    body = (
      <QueryError
        placement="top"
        inset="none"
        compact
        title={t('organizationModelAccess.defaultModelSheet.loadError')}
        onRetry={onRetry}
      />
    );
  } else if (candidates.length === 0) {
    body = (
      <EmptyState
        placement="top"
        inset="none"
        compact
        icon={PackageSearch}
        title={t('common.noModelsAvailable')}
        description={t('organizationModelAccess.defaultModelSheet.emptyDescription')}
      />
    );
  } else {
    body = (
      <View className="gap-2">
        <View className="gap-1">
          <Text variant="heading">{t('organizationModelAccess.defaultModelSheet.specific')}</Text>
          <Text variant="caption">
            {t('organizationModelAccess.defaultModelSheet.specificDescription')}
          </Text>
        </View>
        <RadioGroup label={t('organizationModelAccess.defaultModelSheet.specific')}>
          <RowGroup>
            {candidates.map(option => (
              <ChoiceRow
                key={option.id}
                label={option.name === option.id ? option.id : option.name}
                description={option.name === option.id ? undefined : option.id}
                selected={selectedModel === option.id}
                disabled={!canEdit || saving}
                onPress={() => {
                  onSelectModel(option.id);
                }}
              />
            ))}
          </RowGroup>
        </RadioGroup>
      </View>
    );
  }

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={t('organizationModelAccess.defaultModelSheet.title')}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <ScrollView
        style={{ maxHeight: bodyMaxHeight }}
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-1.5">
          <Text variant="caption">{t('organizationModelAccess.defaultModelSheet.current')}</Text>
          <Text variant="mono" numberOfLines={1} ellipsizeMode="middle">
            {currentDefaultModel ?? t('organizationModelAccess.defaultModelSheet.global')}
          </Text>
        </View>
        <Text variant="muted">{t('organizationModelAccess.defaultModelSheet.description')}</Text>
        {body}
      </ScrollView>
      <ScreenFooter edge="hairline" className="bg-card">
        <View className="gap-2">
          {currentDefaultModel === undefined ? null : (
            <Button variant="outline" disabled={!canEdit || saving} onPress={onReset}>
              <Text>{t('organizationModelAccess.defaultModelSheet.reset')}</Text>
            </Button>
          )}
          <View className="flex-row items-center gap-2">
            <Button variant="outline" className="flex-1" disabled={saving} onPress={onClose}>
              <Text>{t('common.cancel')}</Text>
            </Button>
            <Button
              className="flex-1"
              loading={saving}
              disabled={
                !canEdit ||
                saving ||
                phase !== 'ready' ||
                selectedModel === '' ||
                selectedModel === currentDefaultBaseline(currentDefaultModel)
              }
              onPress={onSave}
            >
              <Text>{t('common.save')}</Text>
            </Button>
          </View>
        </View>
      </ScreenFooter>
    </Sheet>
  );
}

function currentDefaultBaseline(currentDefaultModel: string | undefined): string {
  return currentDefaultModel !== undefined && !isOrganizationAutoModelId(currentDefaultModel)
    ? currentDefaultModel
    : '';
}

type DefaultModelSheetProps = Readonly<{
  visible: boolean;
  organizationId: string;
  canManageBilling?: boolean;
  canEdit: boolean;
  currentDefaultModel?: string;
  models: readonly Readonly<{ id: string; name: string; retires_on?: string }>[];
  modelsLoading?: boolean;
  modelsError?: boolean;
  onRetryModels?: () => void;
  onClose: () => void;
}>;

/**
 * Connected default-model sheet: pins a specific model or resets to the global
 * default. Organization Auto is deliberately not selectable here.
 */
export function DefaultModelSheet({
  visible,
  organizationId,
  canManageBilling = false,
  canEdit,
  currentDefaultModel,
  models,
  modelsLoading = false,
  modelsError = false,
  onRetryModels,
  onClose,
}: DefaultModelSheetProps) {
  const mutation = useConfigureOrgDefaultBehavior(organizationId, canManageBilling);
  const candidates = useMemo(() => defaultModelOptions(models), [models]);
  const baseline = currentDefaultBaseline(currentDefaultModel);
  const [selectedModel, setSelectedModel] = useState(baseline);

  useEffect(() => {
    setSelectedModel(baseline);
  }, [baseline, visible]);

  let phase: DefaultModelSheetPhase = 'ready';
  if (modelsLoading) {
    phase = 'loading';
  } else if (modelsError && candidates.length === 0) {
    phase = 'error';
  }
  const saving = mutation.isPending;

  const save = async () => {
    if (!canEdit || selectedModel === '' || selectedModel === baseline) {
      return;
    }
    try {
      await mutation.mutateAsync({
        organizationId,
        behavior: 'specific',
        specific_model: selectedModel,
      });
      onClose();
    } catch {
      // The mutation hook surfaces the refusal through its toast.
    }
  };

  const reset = async () => {
    if (!canEdit || currentDefaultModel === undefined) {
      return;
    }
    try {
      await mutation.mutateAsync({ organizationId, behavior: 'global' });
      onClose();
    } catch {
      // The mutation hook surfaces the refusal through its toast.
    }
  };

  return (
    <DefaultModelSheetView
      visible={visible}
      currentDefaultModel={currentDefaultModel}
      candidates={candidates}
      phase={phase}
      selectedModel={selectedModel}
      canEdit={canEdit}
      saving={saving}
      onSelectModel={setSelectedModel}
      onSave={() => {
        void save();
      }}
      onReset={() => {
        void reset();
      }}
      onRetry={onRetryModels}
      onClose={onClose}
    />
  );
}
