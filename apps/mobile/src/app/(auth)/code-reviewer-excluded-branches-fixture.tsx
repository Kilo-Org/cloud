import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ExcludedBranchesEditor,
  ExcludedBranchesSkeleton,
} from '@/components/code-reviewer/excluded-branches-editor';
import {
  RepositoryExcludedBranches,
  RepositoryExcludedBranchesSheet,
  RepositoryExclusionPickerSheet,
} from '@/components/code-reviewer/repository-excluded-branches-sheet';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { type RepositoryExclusionTarget } from '@/lib/code-reviewer-excluded-branches';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'happy',
  'error',
  'read-only',
  'repo-list',
  'repo-picker',
  'repo-sheet',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;
const SAMPLE_BRANCHES = ['release', 'production'];
const SAMPLE_REPOSITORY: RepositoryExclusionTarget = { id: 17, fullName: 'acme/api' };
const SAMPLE_REPOSITORIES: RepositoryExclusionTarget[] = [
  SAMPLE_REPOSITORY,
  { id: 'uuid-1', fullName: 'acme/web' },
];
const SAMPLE_EXCLUSION_ENTRIES: RepositoryExcludedBaseBranchesInput[] = [
  {
    repositoryId: SAMPLE_REPOSITORY.id,
    repoFullName: SAMPLE_REPOSITORY.fullName,
    branches: SAMPLE_BRANCHES,
  },
  {
    repositoryId: 'uuid-1',
    repoFullName: 'acme/web',
    branches: ['hotfix'],
  },
];

/**
 * Development-only route for the design gate: the Code Reviewer skipped base
 * branches editor in its loading, empty, happy, error, and read-only states,
 * plus the per-repository list and sheet states. The development fixture path
 * in `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function CodeReviewerExcludedBranchesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  const isRepositoryFixture =
    fixtureState === 'repo-list' || fixtureState === 'repo-picker' || fixtureState === 'repo-sheet';

  const renderFixtureContent = () => {
    if (isRepositoryFixture) {
      return (
        <RepositoryExcludedBranches
          repositories={fixtureState === 'repo-picker' ? [SAMPLE_REPOSITORY] : SAMPLE_REPOSITORIES}
          entries={fixtureState === 'repo-picker' ? [] : SAMPLE_EXCLUSION_ENTRIES}
          disabled={false}
          onOpen={noop}
          onPickRepository={fixtureState === 'repo-picker' ? noop : undefined}
        />
      );
    }
    if (fixtureState === 'loading') {
      return <ExcludedBranchesSkeleton />;
    }
    return (
      <ExcludedBranchesEditor
        branches={fixtureState === 'empty' ? [] : SAMPLE_BRANCHES}
        disabled={fixtureState === 'read-only'}
        onAdd={noop}
        onRemove={noop}
      />
    );
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t(
          isRepositoryFixture
            ? 'codeReviewer.excludedBranches.repoTitle'
            : 'codeReviewer.excludedBranches.title'
        )}
      />
      {fixtureState === 'error' ? (
        <QueryError variant="server" onRetry={noop} />
      ) : (
        <DetailScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {renderFixtureContent()}
        </DetailScreenScrollView>
      )}
      {fixtureState === 'repo-picker' && (
        <RepositoryExclusionPickerSheet
          visible
          repositories={SAMPLE_REPOSITORIES}
          onSelect={noop}
          onClose={noop}
        />
      )}
      {fixtureState === 'repo-sheet' && (
        <RepositoryExcludedBranchesSheet
          visible
          repository={SAMPLE_REPOSITORY}
          branches={SAMPLE_EXCLUSION_ENTRIES[0]?.branches ?? []}
          repositoryEntryCount={SAMPLE_EXCLUSION_ENTRIES.length}
          onAdd={noop}
          onRemove={noop}
          onClose={noop}
        />
      )}
    </View>
  );
}
