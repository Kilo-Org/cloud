import { Redirect, useLocalSearchParams } from 'expo-router';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import {
  GuidelineSourcesEditor,
  GuidelineSourcesSkeleton,
} from '@/components/code-reviewer/guideline-sources-screen';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'empty',
  'populated',
  'invalid-entry',
  'too-many',
  'loading',
  'error',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const TOO_MANY_REPOSITORIES = Array.from(
  { length: 101 },
  (_, index) => `acme/repo-${index + 1}`
).join('\n');

const noop = () => undefined;

function initialValueForState(state: FixtureState): string {
  if (state === 'populated') {
    return 'acme/review-guidelines\nacme/engineering';
  }
  if (state === 'invalid-entry') {
    return 'acme/review-guidelines\nnot-a-repository';
  }
  if (state === 'too-many') {
    return TOO_MANY_REPOSITORIES;
  }
  return '';
}

function FixtureEditor({ initialValue }: Readonly<{ initialValue: string }>) {
  const draftRef = useRef(initialValue);
  return (
    <GuidelineSourcesEditor
      initialValue={initialValue}
      pending={false}
      draftRef={draftRef}
      onStateChange={noop}
      onSave={noop}
    />
  );
}

/**
 * Development-only route for the design gate: the REVIEW.md guideline source
 * repositories editor in its empty, populated, invalid, too-many, loading and
 * error states. The development fixture path in `design-gate-fixture-route.ts`
 * maps to it, and a release build refuses the path outright.
 */
export default function GuidelineSourcesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'empty';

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
            <FixtureEditor key={fixtureState} initialValue={initialValueForState(fixtureState)} />
          )}
        </TabScreenScrollView>
      )}
    </View>
  );
}
