import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ReviewerPreferencesSection } from '@/components/code-reviewer/reviewer-preferences-section';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['github-off', 'github-on', 'gitlab', 'read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the Code Reviewer auto-resolve
 * preference on GitHub off/on, on GitLab, and in a read-only scope. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright.
 */
export default function CodeReviewerAutoResolveFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'github-off';
  const platform = fixtureState === 'gitlab' ? 'gitlab' : 'github';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ReviewerPreferencesSection
          platform={platform}
          data={{
            disableReviewMd: false,
            skipBotPullRequests: true,
            autoResolveFixedThreads: fixtureState === 'github-on' || fixtureState === 'gitlab',
          }}
          canEdit={fixtureState !== 'read-only'}
          isSaving={false}
          onSave={noop}
        />
      </DetailScreenScrollView>
    </View>
  );
}
