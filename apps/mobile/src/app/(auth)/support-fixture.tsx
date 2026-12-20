import { Redirect } from 'expo-router';

import { SupportScreen } from '@/components/support-screen';

export default function SupportFixtureRoute() {
  return __DEV__ ? <SupportScreen /> : <Redirect href="/(auth)/login" />;
}
