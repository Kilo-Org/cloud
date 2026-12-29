import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GitLabSkippedRepositoriesNotice } from '@/components/code-reviewer/gitlab-skipped-repositories-notice';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type SkippedGitLabRepository } from '@/lib/code-reviewer-config';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['single', 'multiple', 'cleanup-failed'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const MISSING_MAINTAINER_REASON = 'Missing Maintainer role or higher on this GitLab project.';
const ACCESS_TOKENS_DISABLED_REASON =
  'Project Access Tokens are not allowed by this project or group settings.';

const SAMPLE_SINGLE: readonly SkippedGitLabRepository[] = [
  {
    projectId: 1,
    repoFullName: 'acme/site',
    reason: MISSING_MAINTAINER_REASON,
  },
];

const SAMPLE_MULTIPLE: readonly SkippedGitLabRepository[] = [
  ...SAMPLE_SINGLE,
  {
    projectId: 2,
    repoFullName: 'acme/api',
    reason: ACCESS_TOKENS_DISABLED_REASON,
  },
];

const SAMPLE_CLEANUP_FAILED: readonly SkippedGitLabRepository[] = [
  {
    projectId: 3,
    repoFullName: 'acme/worker',
    reason: MISSING_MAINTAINER_REASON,
    webhookCleanupFailed: true,
  },
];

const SAMPLES_BY_STATE = {
  single: SAMPLE_SINGLE,
  multiple: SAMPLE_MULTIPLE,
  'cleanup-failed': SAMPLE_CLEANUP_FAILED,
} satisfies Record<FixtureState, readonly SkippedGitLabRepository[]>;

/**
 * Development-only route for the design gate: the GitLab skipped-repositories
 * notice with one repository, multiple repositories, and a failed managed
 * webhook cleanup. The development fixture path in `src/lib/design-gate-fixture-route.ts`
 * maps to it, and a release build refuses the path outright.
 */
export default function CodeReviewerSkippedReposFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'single';
  const skippedRepositories = SAMPLES_BY_STATE[fixtureState];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <GitLabSkippedRepositoriesNotice skippedRepositories={skippedRepositories} />
      </DetailScreenScrollView>
    </View>
  );
}
