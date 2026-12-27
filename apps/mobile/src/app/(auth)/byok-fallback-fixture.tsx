import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ByokKiloCreditsFallbackCardView } from '@/components/account/byok-kilo-credits-fallback-card';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

function ByokFallbackFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(true);
  const active = state === 'loading' || state === 'error' || state === 'readonly' ? state : 'happy';
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ByokKiloCreditsFallbackCardView
          enabled={active === 'loading' || active === 'error' ? undefined : enabled}
          canEdit={active !== 'readonly'}
          loadFailed={active === 'error'}
          isRetrying={false}
          onRetry={active === 'error' ? () => undefined : undefined}
          onChange={setEnabled}
        />
      </TabScreenScrollView>
    </View>
  );
}

/**
 * Development-only route for the BYOK Kilo credits fallback card states
 * (`kiloapp:///dev/byok-fallback-fixture/<state>`). A release build refuses the
 * path outright so the fixture is never reachable while signed out.
 */
export default function ByokFallbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ByokFallbackFixture key={state ?? 'happy'} state={state} />;
}
