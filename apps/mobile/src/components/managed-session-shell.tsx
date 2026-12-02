import { type ReactNode } from 'react';
import { Stack } from 'expo-router';

import { UserWebConnectionProvider } from '@/components/agents/user-web-connection-provider';
import { appScreenLayout } from '@/components/app-screen-layout';
import { type ScreenLayoutProps } from '@/components/centered-state-surface';
import { EventServiceProvider } from '@/components/event-service-provider';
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
    case 'session-changes/[session-id]':
    case 'native-remote': {
      return appScreenLayout(props);
    }
    default: {
      return appScreenLayout({ ...props, children: <HostedFeatureUnavailable /> });
    }
  }
}

export function MobileSessionShell({
  children,
  onlineMounts,
}: Readonly<{ children: ReactNode; onlineMounts?: ReactNode }>) {
  const { utsUserId, offlineUtsUserId, isSigningOut } = useAuth();
  if (utsUserId === undefined) {
    return <UserWebConnectionProvider>{children}</UserWebConnectionProvider>;
  }
  if (isSigningOut) {
    return null;
  }
  const online = offlineUtsUserId === undefined;
  return (
    <EventServiceProvider enabled={online}>
      {online ? <GlanceablePublisherMount /> : null}
      {online ? onlineMounts : null}
      <Stack screenLayout={managedScreenLayout} screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="consent" options={{ presentation: 'modal', gestureEnabled: false }} />
      </Stack>
    </EventServiceProvider>
  );
}
