import { type ReactNode } from 'react';
import { Stack } from 'expo-router';

import { UserWebConnectionProvider } from '@/components/agents/user-web-connection-provider';
import { appScreenLayout } from '@/components/app-screen-layout';
import { type ScreenLayoutProps } from '@/components/centered-state-surface';
import { HostedFeatureUnavailable } from '@/components/hosted-feature-unavailable';
import { useAuth } from '@/lib/auth/auth-context';
import { GlanceablePublisherMount } from '@/lib/glanceable/mount';

function managedScreenLayout(props: ScreenLayoutProps) {
  switch (props.route.name) {
    case '(tabs)':
    case 'context-picker':
    case 'consent':
    case 'consent-details':
    case 'legal/[document]':
    case 'language-picker':
    case 'changelog':
    case 'native-remote': {
      return appScreenLayout(props);
    }
    default: {
      return appScreenLayout({ ...props, children: <HostedFeatureUnavailable /> });
    }
  }
}

export function MobileSessionShell({ children }: Readonly<{ children: ReactNode }>) {
  const { utsUserId, isSigningOut } = useAuth();
  if (utsUserId === undefined) {
    return <UserWebConnectionProvider>{children}</UserWebConnectionProvider>;
  }
  if (isSigningOut) {
    return null;
  }
  return (
    <>
      <GlanceablePublisherMount />
      <Stack screenLayout={managedScreenLayout} screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="consent" options={{ presentation: 'modal', gestureEnabled: false }} />
      </Stack>
    </>
  );
}
