/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  RepositoryModelOverrides,
  type RepositoryModelOverridesControl,
} from '@/components/code-reviewer/repository-model-overrides';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

export type RepositoryModelOverridesFixtureState =
  | 'empty'
  | 'happy'
  | 'outside-scope'
  | 'all-mode'
  | 'add-picker';

const FIXTURE_STATES = ['empty', 'happy', 'outside-scope', 'all-mode', 'add-picker'] as const;

export function isRepositoryModelOverridesFixtureState(
  value: string | undefined
): value is RepositoryModelOverridesFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_REPOSITORIES = [
  { id: 1, fullName: 'acme/api' },
  { id: 2, fullName: 'acme/web' },
  { id: 3, fullName: 'acme/docs' },
  { id: 4, fullName: 'acme/mobile-app' },
] as const;

const FIXTURE_MODELS: ModelOption[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    variants: ['low', 'high'],
    isPreferred: true,
  },
  {
    id: 'kilo-auto/efficient',
    name: 'Auto Efficient',
    variants: ['low', 'high'],
    isPreferred: false,
  },
  { id: 'openai/gpt-5', name: 'GPT-5', variants: [], isPreferred: false },
];

const API_OVERRIDE: RepositoryModelOverrideInput = {
  repositoryId: 1,
  repoFullName: 'acme/api',
  modelSlug: 'anthropic/claude-sonnet-4',
  thinkingEffort: 'high',
};

const HAPPY_OVERRIDES: RepositoryModelOverrideInput[] = [
  API_OVERRIDE,
  {
    repositoryId: 2,
    repoFullName: 'acme/web',
    modelSlug: 'kilo-auto/efficient',
    thinkingEffort: null,
  },
];

const ALL_MODE_OVERRIDES: RepositoryModelOverrideInput[] = [
  API_OVERRIDE,
  {
    repositoryId: 2,
    repoFullName: 'acme/web',
    modelSlug: 'kilo-auto/efficient',
    thinkingEffort: null,
  },
  {
    repositoryId: 3,
    repoFullName: 'acme/docs',
    modelSlug: 'openai/gpt-5',
    thinkingEffort: 'low',
  },
];

const OUTSIDE_SCOPE_OVERRIDES: RepositoryModelOverrideInput[] = [
  API_OVERRIDE,
  {
    repositoryId: 2,
    repoFullName: 'acme/web',
    modelSlug: 'kilo-auto/efficient',
    thinkingEffort: null,
  },
  {
    repositoryId: 99,
    repoFullName: 'acme/archived-service',
    modelSlug: 'openai/gpt-5',
    thinkingEffort: null,
  },
];

function fixtureOverrides(
  state: RepositoryModelOverridesFixtureState
): RepositoryModelOverrideInput[] {
  if (state === 'empty') {
    return [];
  }
  if (state === 'outside-scope') {
    return OUTSIDE_SCOPE_OVERRIDES;
  }
  if (state === 'all-mode') {
    return ALL_MODE_OVERRIDES;
  }
  if (state === 'add-picker') {
    return [API_OVERRIDE];
  }
  return HAPPY_OVERRIDES;
}

function fixtureSelectedIds(state: RepositoryModelOverridesFixtureState): number[] {
  if (state === 'outside-scope') {
    return [2];
  }
  if (state === 'all-mode') {
    return [];
  }
  return [1, 2];
}

/**
 * Development-only renderer for the per-repository model overrides section.
 * Each design-gate link selects one still state (`empty`, `happy`,
 * `outside-scope`, `all-mode`, `add-picker`) without a backend.
 */
export function RepositoryModelOverridesFixture({
  state,
}: Readonly<{ state: RepositoryModelOverridesFixtureState }>) {
  const { t } = useTranslation();
  const controlRef = useRef<RepositoryModelOverridesControl>(null);
  const [overrides, setOverrides] = useState<RepositoryModelOverrideInput[]>(() =>
    fixtureOverrides(state)
  );

  // The add-picker link opens through the same handler its Add control uses,
  // so the sheet still takes the real Portal presentation path.
  useEffect(() => {
    if (state === 'add-picker') {
      controlRef.current?.openAddSheet();
    }
  }, [state]);

  const handleSet = (override: RepositoryModelOverrideInput) => {
    setOverrides(current => [
      ...current.filter(entry => entry.repositoryId !== override.repositoryId),
      override,
    ]);
  };
  const handleRemove = (repositoryId: number | string) => {
    setOverrides(current => current.filter(entry => entry.repositoryId !== repositoryId));
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.repositories')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RepositoryModelOverrides
          repositories={FIXTURE_REPOSITORIES}
          overrides={overrides}
          selectedRepositoryIds={fixtureSelectedIds(state)}
          reviewAllRepositories={state === 'all-mode'}
          repositoriesLoaded
          defaultModelSlug="anthropic/claude-sonnet-4"
          models={FIXTURE_MODELS}
          modelsLoading={false}
          disabled={false}
          onSet={handleSet}
          onRemove={handleRemove}
          controlRef={controlRef}
        />
      </DetailScreenScrollView>
    </View>
  );
}
