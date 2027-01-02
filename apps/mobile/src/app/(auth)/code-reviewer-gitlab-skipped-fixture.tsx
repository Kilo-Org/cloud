import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GitLabSkippedRepositoriesBanner } from '@/components/code-reviewer/gitlab-skipped-repositories-banner';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type SkippedGitLabRepository } from '@/lib/hooks/use-code-reviewer';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['single-cleanup-failed', 'multiple'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_REPOSITORIES = {
  'single-cleanup-failed': [
    {
      projectId: 1,
      repoFullName: 'acme/payments',
      reason: 'Project access token could not be created.',
      webhookCleanupFailed: true,
    },
  ],
  multiple: [
    {
      projectId: 2,
      repoFullName: 'acme/web',
      reason: 'Project access token could not be created.',
    },
    {
      projectId: 3,
      repoFullName: 'acme/api',
      reason: 'Repository is archived.',
      webhookCleanupFailed: true,
    },
  ],
} satisfies Record<FixtureState, readonly SkippedGitLabRepository[]>;

/**
 * Development-only route for the design gate: the GitLab partial-enable
 * skipped-repositories banner with one skipped repository whose managed
 * webhook cleanup failed, and with multiple skipped repositories.
 */
export default function CodeReviewerGitLabSkippedFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'multiple';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <GitLabSkippedRepositoriesBanner repositories={FIXTURE_REPOSITORIES[fixtureState]} />
      </DetailScreenScrollView>
    </View>
  );
}
