import { Redirect, useLocalSearchParams } from 'expo-router';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  GuidelineSourcesEditor,
  GuidelineSourcesSkeleton,
} from '@/components/code-reviewer/guideline-sources-editor';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['loading', 'empty', 'happy', 'invalid', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;
const HAPPY_SOURCES = 'acme/guidelines\nacme/policies';
const INVALID_SOURCES = 'acme/guidelines\nhttps://github.com/acme/x';
const INVALID_PREVIEW = 'https://github.com/acme/x';

/**
 * Development-only route for the design gate: the Code Reviewer guideline
 * source repositories editor in its loading, empty, happy, validation-error
 * and read-error states. The development fixture path is mapped in
 * `src/lib/design-gate-fixture-route.ts`, and a release build refuses it.
 */
export default function CodeReviewerGuidelineSourcesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const draftRef = useRef('');

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  const error =
    fixtureState === 'invalid'
      ? t('codeReviewer.guidelineSources.invalid', { repository: INVALID_PREVIEW })
      : null;
  let initial = HAPPY_SOURCES;
  if (fixtureState === 'empty') {
    initial = '';
  } else if (fixtureState === 'invalid') {
    initial = INVALID_SOURCES;
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.guidelineSources.title')} />
      {fixtureState === 'error' ? (
        <QueryError variant="server" onRetry={noop} />
      ) : (
        <TabScreenScrollView
          automaticallyAdjustKeyboardInsets
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
        >
          {fixtureState === 'loading' ? (
            <GuidelineSourcesSkeleton />
          ) : (
            <GuidelineSourcesEditor
              key={fixtureState}
              initial={initial}
              error={error}
              showEmptyHint={fixtureState === 'empty'}
              pending={false}
              onChangeText={noop}
              onSave={noop}
              draftRef={draftRef}
            />
          )}
        </TabScreenScrollView>
      )}
    </View>
  );
}
