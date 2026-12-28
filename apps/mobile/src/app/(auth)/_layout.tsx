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
    </Stack>
  );
}
