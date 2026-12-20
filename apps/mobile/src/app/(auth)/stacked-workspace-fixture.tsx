import { Redirect, useLocalSearchParams } from 'expo-router';

import { StackedWorkspaceFixture } from '@/components/agents/stacked-workspace-fixture';

/**
 * Development-only design-gate route for the stacked-workspace states. It sits
 * in `(auth)` so the signed-out parity emulator can open it, and the dev-only
 * path in `src/app/+native-intent.tsx` forwards the `state` query. A release
 * build refuses the route outright.
 */
export default function StackedWorkspaceFixtureRoute() {
  const params = useLocalSearchParams<{ state?: string | string[] }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const state = Array.isArray(params.state) ? params.state[0] : params.state;
  return <StackedWorkspaceFixture state={state ?? 'actions-happy'} />;
}
