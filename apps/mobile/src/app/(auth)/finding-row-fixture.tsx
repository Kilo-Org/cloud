import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  FindingRowFixture,
  type FindingRowFixtureState,
  isFindingRowFixtureState,
} from '@/components/security-agent/finding-row-fixture';

/**
 * Development-only route for the finding row's inline quick actions. The
 * fixture links in `src/app/+native-intent.tsx` map to it, and a release build
 * refuses the path outright so the fixture is never reachable.
 */
export default function FindingRowFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: FindingRowFixtureState = isFindingRowFixtureState(state) ? state : 'happy';
  return <FindingRowFixture key={fixtureState} state={fixtureState} />;
}
