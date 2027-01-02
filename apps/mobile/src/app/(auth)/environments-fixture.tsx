import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  EnvironmentsListFixture,
  isEnvironmentsListFixtureState,
} from '@/components/cloud-environments/environments-list-fixture';

/**
 * Development-only route for the design gate: the environments list against
 * fixed answers. A release build refuses the path outright so the fixture is
 * never reachable while signed out.
 */
export default function EnvironmentsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return (
    <EnvironmentsListFixture state={isEnvironmentsListFixtureState(state) ? state : 'happy'} />
  );
}
