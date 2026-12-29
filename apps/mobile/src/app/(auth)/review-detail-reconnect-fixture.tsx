import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { reviewFailureCopy } from '@/components/code-reviewer/review-detail-helpers';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { Card } from '@/components/ui/card';
import { ExternalLink } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['permitted', 'read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const REJECTED_CREDENTIAL_MESSAGE =
  'Dispatch failed: GitLab rejected the connected credential while preparing this review of org/repo. Reconnect the GitLab integration, then retry.';

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only route for the design gate: the failed-review GitLab
 * reconnect recovery as a permitted viewer and as an organization member
 * without connect permission. A release build refuses the path outright.
 */
export default function ReviewDetailReconnectFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'permitted';
  const failureCopy = reviewFailureCopy(t, REJECTED_CREDENTIAL_MESSAGE, null);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.reviewDetail.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Card className="mt-2 bg-danger-tile-bg">
          <Text className="text-xs text-destructive">{failureCopy.message}</Text>
          {fixtureState === 'permitted' ? (
            <View className="self-start">
              <StateAction
                label={t('prReview.connect.reconnectTitleGitLab')}
                icon={ExternalLink}
                emphasis="quiet"
                onPress={() => undefined}
              />
            </View>
          ) : (
            <Text variant="muted" className="text-xs">
              {t('prReview.connect.reconnectAdminOnlyDescription')}
            </Text>
          )}
        </Card>
      </DetailScreenScrollView>
    </View>
  );
}
