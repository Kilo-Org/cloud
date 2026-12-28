import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { openModelPicker } from '@/components/agents/model-selector';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  LINE_ACTION_BOX_CLASS,
  LINE_ACTION_HIT_SLOP,
  ROW_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import { modelLabelFromCatalogue } from '@/lib/auto-model-name';
import { type ModelOption, thinkingEffortLabel } from '@/lib/hooks/use-available-models';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { cn } from '@/lib/utils';

/** One repository the section can override: its platform id and its display name. */
export type OverridableRepository = Readonly<{
  id: number | string;
  fullName: string;
}>;

/**
 * Per-repository model + thinking effort (the web form's "Per-repository
 * model" block). Every selected repository gets a row; a row without an
 * override follows the reviewer's default model, and picking a model writes an
 * override while Reset removes it.
 *
 * The model choice and Reset are sibling touch targets rather than one nested
 * inside the other: a pressable inside a pressable is the shape Android
 * dispatches to whichever node claims the touch first, and the screen reader
 * then meets two controls for one row.
 */
export function RepositoryModelOverrides({
  repositories,
  overrides,
  defaultModelSlug,
  models,
  modelsLoading,
  disabled,
  onSet,
  onRemove,
}: Readonly<{
  repositories: readonly OverridableRepository[];
  overrides: readonly RepositoryModelOverrideInput[];
  defaultModelSlug: string;
  models: ModelOption[];
  modelsLoading: boolean;
  disabled: boolean;
  onSet: (override: RepositoryModelOverrideInput) => void;
  onRemove: (repositoryId: number | string) => void;
}>) {
  const { t } = useTranslation();
  const pushOnce = useSinglePushRoute();

  // Both indexes keep the first entry for a duplicate key, matching Array.find.
  const overridesById = useMemo(() => {
    const byId = new Map<number | string, RepositoryModelOverrideInput>();
    for (const override of overrides) {
      const repositoryId = override.repositoryId;
      if (!byId.has(repositoryId)) {
        byId.set(repositoryId, override);
      }
    }
    return byId;
  }, [overrides]);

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

  if (repositories.length === 0) {
    return null;
  }

  const modelLine = (override: RepositoryModelOverrideInput | undefined) => {
    if (!override) {
      return t('codeReviewer.repoModels.defaultModel');
    }
    const model = modelsById.get(override.modelSlug);
    const label = modelLabelFromCatalogue(model ? [model] : [], override.modelSlug);
    return override.thinkingEffort
      ? `${label} · ${thinkingEffortLabel(override.thinkingEffort)}`
      : label;
  };

  const openPicker = (
    repo: OverridableRepository,
    override: RepositoryModelOverrideInput | undefined
  ) => {
    openModelPicker(pushOnce, {
      options: models,
      value: override?.modelSlug ?? defaultModelSlug,
      variant: override?.thinkingEffort ?? '',
      acceptsVariant: true,
      onSelect: (modelSlug, variant) => {
        onSet({
          repositoryId: repo.id,
          repoFullName: repo.fullName,
          modelSlug,
          thinkingEffort: variant || null,
        });
      },
    });
  };

  return (
    <Section label={t('codeReviewer.repoModels.title')} className="mt-6">
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.repoModels.description')}
      </Text>
      <RowGroup>
        {repositories.map(repo => {
          const override = overridesById.get(repo.id);
          return (
            <View key={String(repo.id)} className="flex-row items-center gap-3 px-4 py-3">
              <Pressable
                className={cn(
                  ROW_TARGET_CLASS,
                  'min-w-0 flex-1 justify-center active:opacity-70',
                  (disabled || modelsLoading) && 'opacity-60'
                )}
                disabled={disabled || modelsLoading}
                accessibilityRole="button"
                accessibilityLabel={repo.fullName}
                accessibilityHint={t('codeReviewer.repoModels.changeHint')}
                accessibilityState={{ disabled: disabled || modelsLoading }}
                onPress={() => {
                  openPicker(repo, override);
                }}
              >
                <Text className="text-sm font-medium" numberOfLines={1}>
                  {repo.fullName}
                </Text>
                <Text variant="muted" className="mt-0.5 text-xs" numberOfLines={1}>
                  {modelLine(override)}
                </Text>
              </Pressable>
              {override ? (
                <Pressable
                  className={cn(LINE_ACTION_BOX_CLASS, 'justify-center px-2 active:opacity-70')}
                  hitSlop={LINE_ACTION_HIT_SLOP}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityLabel={t('codeReviewer.repoModels.resetLabel', {
                    repository: repo.fullName,
                  })}
                  accessibilityState={{ disabled }}
                  onPress={() => {
                    onRemove(repo.id);
                  }}
                >
                  <Text variant="muted" className="text-xs underline">
                    {t('securityAgent.filter.reset')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </RowGroup>
    </Section>
  );
}
