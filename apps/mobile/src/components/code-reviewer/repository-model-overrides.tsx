import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { Portal } from '@rn-primitives/portal';
import { type Ref, useCallback, useImperativeHandle, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { openModelPicker } from '@/components/agents/model-selector';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  LINE_ACTION_BOX_CLASS,
  LINE_ACTION_HIT_SLOP,
  ROW_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import { modelLabelFromCatalogue } from '@/lib/auto-model-name';
import {
  addableRepositoryOptions,
  buildRepositoryModelOverrideItems,
  type OverridableRepository,
  repositoryIdKey,
  type RepositoryModelOverrideItem,
} from '@/lib/code-reviewer-repo-models';
import { type ModelOption, thinkingEffortLabel } from '@/lib/hooks/use-available-models';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { cn } from '@/lib/utils';

import { AddRepositoryOverrideSheet } from './add-repository-override-sheet';

export type { OverridableRepository } from '@/lib/code-reviewer-repo-models';

/** Imperative control over the add sheet, sharing the Add button's open path. */
export type RepositoryModelOverridesControl = Readonly<{
  openAddSheet: () => void;
}>;

/**
 * Per-repository model + thinking effort (the web form's "Per-repository
 * model" block). The rows are the union of saved overrides and repositories
 * added in this session, independent of the automatic review scope. Picking a
 * model writes an override; Reset clears the saved override while keeping a
 * session draft visible; Remove dismisses both.
 *
 * The model choice, Reset and Remove are sibling touch targets rather than one
 * nested inside the other: a pressable inside a pressable is the shape Android
 * dispatches to whichever node claims the touch first, and the screen reader
 * then meets two controls for one row.
 */
export function RepositoryModelOverrides({
  repositories,
  overrides,
  selectedRepositoryIds,
  reviewAllRepositories,
  repositoriesLoaded,
  defaultModelSlug,
  models,
  modelsLoading,
  disabled,
  onSet,
  onRemove,
  controlRef,
}: Readonly<{
  repositories: readonly OverridableRepository[];
  overrides: readonly RepositoryModelOverrideInput[];
  selectedRepositoryIds: readonly (number | string)[];
  reviewAllRepositories: boolean;
  repositoriesLoaded: boolean;
  defaultModelSlug: string;
  models: ModelOption[];
  modelsLoading: boolean;
  disabled: boolean;
  onSet: (override: RepositoryModelOverrideInput) => void;
  onRemove: (repositoryId: number | string) => void;
  controlRef?: Ref<RepositoryModelOverridesControl>;
}>) {
  const { t } = useTranslation();
  const pushOnce = useSinglePushRoute();
  const [drafts, setDrafts] = useState<OverridableRepository[]>([]);
  const [addSheetVisible, setAddSheetVisible] = useState(false);
  const openAddSheet = useCallback(() => {
    setAddSheetVisible(true);
  }, []);
  useImperativeHandle(controlRef, () => ({ openAddSheet }), [openAddSheet]);

  const items = useMemo(
    () =>
      buildRepositoryModelOverrideItems({
        overrides,
        drafts,
        repositories,
        repositoriesLoaded,
        reviewAllRepositories,
        selectedRepositoryIds,
      }),
    [
      overrides,
      drafts,
      repositories,
      repositoriesLoaded,
      reviewAllRepositories,
      selectedRepositoryIds,
    ]
  );
  const listedIds = useMemo(() => items.map(item => item.repositoryId), [items]);
  const addable = useMemo(
    () => addableRepositoryOptions(repositories, listedIds),
    [repositories, listedIds]
  );

  // Both indexes keep the first entry for a duplicate key, matching Array.find.
  const modelsById = useMemo(() => {
    const byId = new Map<string, ModelOption>();
    for (const model of models) {
      const id = model.id;
      if (!byId.has(id)) {
        byId.set(id, model);
      }
    }
    return byId;
  }, [models]);

  const modelLine = (override: RepositoryModelOverrideInput | null) => {
    if (!override) {
      return t('codeReviewer.repoModels.defaultModel');
    }
    const model = modelsById.get(override.modelSlug);
    const label = modelLabelFromCatalogue(model ? [model] : [], override.modelSlug);
    return override.thinkingEffort
      ? `${label} · ${thinkingEffortLabel(override.thinkingEffort)}`
      : label;
  };

  const openPicker = (item: RepositoryModelOverrideItem) => {
    openModelPicker(pushOnce, {
      options: models,
      value: item.override?.modelSlug ?? defaultModelSlug,
      variant: item.override?.thinkingEffort ?? '',
      acceptsVariant: true,
      onSelect: (modelSlug, variant) => {
        onSet({
          repositoryId: item.repositoryId,
          repoFullName: item.repoFullName,
          modelSlug,
          thinkingEffort: variant || null,
        });
      },
    });
  };

  const addDraft = (repository: OverridableRepository) => {
    setDrafts(current =>
      current.some(draft => draft.id === repository.id) ? current : [...current, repository]
    );
  };

  const removeItem = (item: RepositoryModelOverrideItem) => {
    if (drafts.some(draft => draft.id === item.repositoryId)) {
      setDrafts(current => current.filter(draft => draft.id !== item.repositoryId));
    }
    if (item.override !== null) {
      onRemove(item.repositoryId);
    }
  };

  // Reset clears the saved override but keeps the row as a session draft, so
  // the reader can pick another model without re-adding the repository.
  const resetItem = (item: RepositoryModelOverrideItem) => {
    addDraft({ id: item.repositoryId, fullName: item.repoFullName });
    onRemove(item.repositoryId);
  };

  return (
    <Section label={t('codeReviewer.repoModels.title')} className="mt-6">
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.repoModels.description')}
      </Text>
      {items.length === 0 ? (
        <Card className="gap-1">
          <Text className="text-sm font-medium">{t('codeReviewer.repoModels.emptyTitle')}</Text>
          {addable.length > 0 ? (
            <Text variant="muted" className="text-xs">
              {t('codeReviewer.repoModels.emptyDescription')}
            </Text>
          ) : null}
        </Card>
      ) : (
        <RowGroup>
          {items.map(item => (
            <View key={repositoryIdKey(item.repositoryId)} className="gap-2 px-4 py-3">
              <View className="flex-row items-center gap-3">
                <Pressable
                  className={cn(
                    ROW_TARGET_CLASS,
                    'min-w-0 flex-1 justify-center active:opacity-70',
                    (disabled || modelsLoading) && 'opacity-60'
                  )}
                  disabled={disabled || modelsLoading}
                  accessibilityRole="button"
                  accessibilityLabel={item.repoFullName}
                  accessibilityHint={t('codeReviewer.repoModels.changeHint')}
                  accessibilityState={{ disabled: disabled || modelsLoading }}
                  onPress={() => {
                    openPicker(item);
                  }}
                >
                  <Text className="text-sm font-medium" numberOfLines={1}>
                    {item.repoFullName}
                  </Text>
                  <Text variant="muted" className="mt-0.5 text-xs" numberOfLines={1}>
                    {modelLine(item.override)}
                  </Text>
                </Pressable>
                {item.override !== null ? (
                  <Pressable
                    className={cn(
                      LINE_ACTION_BOX_CLASS,
                      'min-w-10 justify-center px-2 active:opacity-70'
                    )}
                    hitSlop={LINE_ACTION_HIT_SLOP}
                    disabled={disabled}
                    accessibilityRole="button"
                    accessibilityLabel={t('codeReviewer.repoModels.resetLabel', {
                      repository: item.repoFullName,
                    })}
                    accessibilityState={{ disabled }}
                    onPress={() => {
                      resetItem(item);
                    }}
                  >
                    <Text variant="muted" className="text-xs underline">
                      {t('securityAgent.filter.reset')}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  className={cn(
                    LINE_ACTION_BOX_CLASS,
                    'min-w-10 justify-center px-2 active:opacity-70'
                  )}
                  hitSlop={LINE_ACTION_HIT_SLOP}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityLabel={t('codeReviewer.repoModels.removeLabel', {
                    repository: item.repoFullName,
                  })}
                  accessibilityState={{ disabled }}
                  onPress={() => {
                    removeItem(item);
                  }}
                >
                  <Text variant="muted" className="text-xs underline">
                    {t('common.remove')}
                  </Text>
                </Pressable>
              </View>
              {!item.inScope || item.availability === 'unavailable' ? (
                <View className="gap-1">
                  <View className="flex-row flex-wrap gap-1.5">
                    {!item.inScope ? (
                      <View className="rounded-full border border-border px-2 py-0.5">
                        <Text variant="muted" className="text-xs">
                          {t('codeReviewer.repoModels.outsideScopeBadge')}
                        </Text>
                      </View>
                    ) : null}
                    {item.availability === 'unavailable' ? (
                      <View className="rounded-full border border-border px-2 py-0.5">
                        <Text variant="muted" className="text-xs">
                          {t('codeReviewer.repoModels.unavailableBadge')}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {!item.inScope ? (
                    <Text variant="muted" className="text-xs">
                      {t('codeReviewer.repoModels.outsideScopeNote')}
                    </Text>
                  ) : null}
                  {item.availability === 'unavailable' ? (
                    <Text variant="muted" className="text-xs">
                      {t('codeReviewer.repoModels.unavailableNote')}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          ))}
        </RowGroup>
      )}
      <Button
        variant="outline"
        size="action"
        disabled={disabled || addable.length === 0}
        accessibilityLabel={t('codeReviewer.repoModels.addButton')}
        onPress={openAddSheet}
      >
        <Text className="text-sm font-medium">{t('codeReviewer.repoModels.addButton')}</Text>
      </Button>
      <Portal name="repository-model-overrides-add-sheet">
        <AddRepositoryOverrideSheet
          visible={addSheetVisible}
          repositories={repositories}
          excludedIds={listedIds}
          disabled={disabled}
          onSelect={addDraft}
          onClose={() => {
            setAddSheetVisible(false);
          }}
        />
      </Portal>
    </Section>
  );
}
