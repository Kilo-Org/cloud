import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { RepositorySkippedBranches } from '@/components/code-reviewer/repository-skipped-branches';
import { RepositorySkippedBranchesSheet } from '@/components/code-reviewer/repository-skipped-branches-sheet';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'list',
  'sheet-empty',
  'sheet-happy',
  'sheet-error',
  'sheet-saving',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const FIXTURE_REPOSITORIES = [
  { id: 101, fullName: 'acme/api' },
  { id: 'bb-uuid-2', fullName: 'acme/web' },
] as const;

const FIXTURE_EXCLUSIONS: RepositoryExcludedBaseBranchesInput[] = [
  { repositoryId: 101, repoFullName: 'acme/api', branches: ['main', 'release'] },
  { repositoryId: 'bb-uuid-2', repoFullName: 'acme/web', branches: ['develop'] },
];

function normalizeState(state: string | undefined): FixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'list';
}

/**
 * Development-only route for the design gate: the per-repository skipped base
 * branches list and the empty, happy, error, and saving sheet states. The
 * development fixture path in `design-gate-fixture-route.ts` maps to it, and a
 * release build refuses the path outright.
 */
export default function CodeReviewerBranchExclusionsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = normalizeState(state);
  const sheetOpen = active !== 'list';
  let sheetBranches: string[] = ['main', 'release'];
  if (active === 'sheet-empty') {
    sheetBranches = [];
  } else if (active === 'sheet-error') {
    sheetBranches = ['main'];
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RepositorySkippedBranches
          repositories={FIXTURE_REPOSITORIES}
          exclusions={FIXTURE_EXCLUSIONS}
          disabled={false}
          onSave={() => Promise.resolve()}
        />
      </DetailScreenScrollView>
      {sheetOpen ? (
        <RepositorySkippedBranchesSheet
          key={active}
          repositoryFullName="acme/api"
          branches={sheetBranches}
          repositoryEntryCount={FIXTURE_EXCLUSIONS.length}
          initialSaveError={active === 'sheet-error' ? t('common.couldNotSaveSetting') : null}
          initiallySaving={active === 'sheet-saving'}
          onClose={() => undefined}
          onSave={() => Promise.resolve()}
        />
      ) : null}
    </View>
  );
}
