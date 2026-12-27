import { Redirect, useLocalSearchParams } from 'expo-router';

import { BrowserControlFixture } from '@/components/organization/browser-control-fixture';

export default function BrowserControlFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <BrowserControlFixture key={state ?? 'happy'} state={state} />;
}
