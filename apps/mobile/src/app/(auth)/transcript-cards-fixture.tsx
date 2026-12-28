import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isTranscriptCardsFixtureState,
  TranscriptCardsFixture,
  type TranscriptCardsFixtureState,
} from '@/components/agents/transcript-cards-fixture';

/**
 * Development-only route for the design gate: the review feedback, runtime
 * continuation, and auto-commit transcript cards. A release build refuses the
 * path outright so the fixture is never reachable while signed out.
 */
export default function TranscriptCardsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: TranscriptCardsFixtureState = isTranscriptCardsFixtureState(state)
    ? state
    : 'review';
  return <TranscriptCardsFixture state={fixtureState} />;
}
