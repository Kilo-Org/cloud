import { Redirect, useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  EnvironmentBuildRecoveryFixture,
  type EnvironmentBuildRecoveryFixtureState,
  isEnvironmentBuildRecoveryFixtureState,
} from '@/components/agents/environment-build-recovery-fixture';

/**
 * Development-only route for the design gate: the environment build recovery
 * detail in its loading, empty, error, failed, building, and read-only states.
 * The development fixture path in `+native-intent.tsx` maps to it, and a
 * release build refuses the path outright.
 */
export default function EnvironmentBuildRecoveryFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const insets = useSafeAreaInsets();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: EnvironmentBuildRecoveryFixtureState = isEnvironmentBuildRecoveryFixtureState(
    state
  )
    ? state
    : 'failed';
  return (
    <View className="flex-1 bg-card" style={{ paddingTop: insets.top }}>
      <EnvironmentBuildRecoveryFixture key={fixtureState} state={fixtureState} />
    </View>
  );
}
