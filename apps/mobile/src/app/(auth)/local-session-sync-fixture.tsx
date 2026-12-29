import { Redirect, useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';

import { LocalSessionSyncSheetView } from '@/components/organization/local-session-sync-sheet';

const FIXTURE_STATES = [
  'allowed',
  'denied',
  'unreadable',
  'trial-readonly',
  'loading',
  'error',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'allowed';
}

const noop = () => undefined;

function fixturePhase(active: FixtureState) {
  if (active === 'loading') {
    return { kind: 'loading' } as const;
  }
  if (active === 'error') {
    return { kind: 'error', isRetrying: false, onRetry: noop } as const;
  }
  if (active === 'unreadable') {
    return {
      kind: 'ready',
      localSessionSync: null,
      isTrialReadOnly: false,
      saveStatus: { kind: 'idle' },
      onPolicyChange: noop,
    } as const;
  }
  if (active === 'trial-readonly') {
    return {
      kind: 'ready',
      localSessionSync: 'allow',
      isTrialReadOnly: true,
      saveStatus: { kind: 'idle' },
      onPolicyChange: noop,
    } as const;
  }
  return {
    kind: 'ready',
    localSessionSync: active === 'denied' ? 'deny' : 'allow',
    isTrialReadOnly: false,
    saveStatus: { kind: 'idle' },
    onPolicyChange: noop,
  } as const;
}

/** Development-only route for the design gate's six local session sync states. */
export default function LocalSessionSyncFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = fixtureState(state);
  return (
    <View className="flex-1 bg-background">
      <LocalSessionSyncSheetView visible onClose={noop} phase={fixturePhase(active)} />
    </View>
  );
}
