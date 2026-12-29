import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ReviewAttemptPicker } from '@/components/code-reviewer/review-attempt-picker';
import {
  resolveEffectiveReviewAttemptId,
  type ReviewAttemptSummary,
} from '@/components/code-reviewer/review-spectator-behavior';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const ATTEMPT_ONE = '00000000-0000-4000-8000-000000000001';
const ATTEMPT_TWO = '00000000-0000-4000-8000-000000000002';

const FIXTURE_STATES = ['multi-running', 'multi-completed-fallback', 'open', 'single'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function fixtureAttempt(
  over: Partial<ReviewAttemptSummary> &
    Pick<ReviewAttemptSummary, 'id' | 'attempt_number' | 'status'>
): ReviewAttemptSummary {
  return {
    retry_reason: null,
    session_id: null,
    cli_session_id: null,
    terminal_reason: null,
    ...over,
  };
}

function attemptsForState(state: FixtureState): readonly ReviewAttemptSummary[] {
  const completed = fixtureAttempt({
    id: ATTEMPT_ONE,
    attempt_number: 1,
    status: 'completed',
    session_id: 'session-001',
  });
  const running = fixtureAttempt({
    id: ATTEMPT_TWO,
    attempt_number: 2,
    status: 'running',
    session_id: 'session-002',
  });
  const failed = fixtureAttempt({
    id: ATTEMPT_TWO,
    attempt_number: 2,
    status: 'failed',
    terminal_reason: 'dispatch_failed',
  });
  if (state === 'single') {
    return [completed];
  }
  if (state === 'multi-completed-fallback') {
    return [completed, failed];
  }
  return [completed, running];
}

/**
 * Development-only route for the design gate: the code review transcript
 * attempt picker with a running latest attempt, a completed fallback, an open
 * menu, and a single-attempt review that hides the control. The development
 * fixture path in `src/app/+native-intent.tsx` maps to it, and a release build
 * refuses the path outright.
 */
export default function CodeReviewAttemptPickerFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | undefined>(undefined);

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'multi-running';
  const attempts = attemptsForState(fixtureState);
  const effectiveAttemptId = resolveEffectiveReviewAttemptId(attempts, selectedAttemptId);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ReviewAttemptPicker
          attempts={attempts}
          selectedAttemptId={effectiveAttemptId}
          onSelect={setSelectedAttemptId}
          initiallyOpen={fixtureState === 'open'}
        />
      </DetailScreenScrollView>
    </View>
  );
}
