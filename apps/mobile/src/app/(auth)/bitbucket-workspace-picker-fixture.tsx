import { Redirect, useLocalSearchParams } from 'expo-router';

import { BitbucketWorkspacePickerFixture } from '@/components/code-reviewer/bitbucket-workspace-picker-fixture';

/**
 * Development-only route for the design gate: the Bitbucket workspace picker
 * against fixed states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function BitbucketWorkspacePickerFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <BitbucketWorkspacePickerFixture key={state ?? 'happy'} state={state} />;
}
