import { Stack } from 'expo-router';

import { appSurfaceSceneLayout } from '@/components/app-screen-layout';
import { useFormSheetScreenOptions } from '@/lib/form-sheet';

export const unstable_settings = {
  initialRouteName: 'login',
};

export default function AuthLayout() {
  const searchSheetOptions = useFormSheetScreenOptions({ searchable: true });

  return (
    <Stack screenLayout={appSurfaceSceneLayout} screenOptions={{ headerShown: false }}>
      <Stack.Screen name="login" />
      <Stack.Screen name="legal/[document]" />
      <Stack.Screen name="language-picker" options={searchSheetOptions} />
      {/* The development-only Kilo Pass referrals fixture renders the same screen
          as `/(app)/kilo-pass-referrals`, whose route is presented as a modal, so
          it takes the same presentation. Pushed, it would paint the sheet header
          at the window top and the design gate would measure a card instead of
          the page sheet a reader actually gets. */}
      <Stack.Screen
        name="kilo-pass-referrals-fixture"
        options={{
          presentation: 'modal',
          headerShown: false,
        }}
      />
    </Stack>
  );
}
