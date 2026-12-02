import { type ReactNode } from 'react';
import { Stack } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { UserWebConnectionProvider } from '@/components/agents/user-web-connection-provider';
import { appScreenLayout } from '@/components/app-screen-layout';
import { type ScreenLayoutProps } from '@/components/centered-state-surface';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';

function ManagedAccount() {
  const { t } = useTranslation();
  const { signOut } = useAuth();
  const { email } = useCurrentUserId();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('preferences.account')} />
      <View className="gap-4 px-4 py-4">
        {email ? <Text>{email}</Text> : null}
        <Button
          variant="destructive"
          onPress={() => {
            void signOut();
          }}
        >
          <Text>{t('common.signOut')}</Text>
        </Button>
      </View>
    </View>
  );
}

function managedScreenLayout(props: ScreenLayoutProps) {
  switch (props.route.name) {
    case 'consent':
    case 'consent-details':
    case 'legal/[document]':
    case 'native-remote': {
      return appScreenLayout(props);
    }
    default: {
      return appScreenLayout({ ...props, children: <ManagedAccount /> });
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
    <Stack screenLayout={managedScreenLayout} screenOptions={{ headerShown: false }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="consent" options={{ presentation: 'modal', gestureEnabled: false }} />
    </Stack>
  );
}
