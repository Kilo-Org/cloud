/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GitLabSkippedRepositoriesNotice } from '@/components/code-reviewer/gitlab-skipped-repositories-notice';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Text } from '@/components/ui/text';
import { type SkippedRepository } from '@/lib/code-reviewer-config';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['single', 'multiple', 'webhook-cleanup-failed', 'empty'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_REPOSITORIES = {
  single: [
    {
      projectId: 1,
      repoFullName: 'acme/checkout',
      reason: 'Missing Maintainer role or higher on this GitLab project.',
    },
  ],
  multiple: [
    {
      projectId: 1,
      repoFullName: 'acme/checkout',
      reason: 'Missing Maintainer role or higher on this GitLab project.',
    },
    {
      projectId: 2,
      repoFullName: 'acme/billing',
      reason: 'GitLab project access token creation failed.',
    },
  ],
  'webhook-cleanup-failed': [
    {
      projectId: 3,
      repoFullName: 'acme/notifications',
      reason: 'GitLab project access token creation failed.',
      webhookCleanupFailed: true,
    },
  ],
  empty: [],
} satisfies Record<FixtureState, SkippedRepository[]>;

/**
 * Development-only route for the design gate: the GitLab partial-enable
 * skipped-repositories notice in its single, multiple, webhook-cleanup-failed,
 * and empty states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright.
 */
export default function CodeReviewerGitLabPartialEnableFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'single';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <GitLabSkippedRepositoriesNotice repositories={FIXTURE_REPOSITORIES[fixtureState]} />
        {fixtureState === 'empty' ? (
          <Text variant="muted" className="text-sm">
            No repositories skipped — the notice stays hidden.
          </Text>
        ) : null}
      </DetailScreenScrollView>
    </View>
  );
}
