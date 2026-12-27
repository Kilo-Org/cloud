/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { type ProviderKey, ProviderKeyRow } from '@/components/account/provider-key-row';
import { ProviderKeysScreen } from '@/components/account/provider-keys-screen';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { TRPCProvider } from '@/lib/trpc';

const FIXTURE_KEYS: readonly ProviderKey[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    provider_id: 'anthropic',
    provider_name: 'Anthropic',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: false,
    supports_catalog_mode: true,
    can_change_catalog_mode: true,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    created_by: '00000000-0000-4000-8000-000000000010',
    private_provider: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    provider_id: 'groq',
    provider_name: 'Groq',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: true,
    supports_catalog_mode: true,
    can_change_catalog_mode: true,
    created_at: '2026-01-02T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    created_by: '00000000-0000-4000-8000-000000000010',
    private_provider: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    provider_id: 'openai-chatgpt',
    provider_name: 'OpenAI (Sign in with ChatGPT)',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: false,
    supports_catalog_mode: false,
    can_change_catalog_mode: false,
    created_at: '2026-01-03T00:00:00.000Z',
    updated_at: '2026-01-03T00:00:00.000Z',
    created_by: '00000000-0000-4000-8000-000000000010',
    private_provider: null,
  },
];

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient() {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://provider-keys-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Provider keys fixture does not allow writes');
          }
          if (url.includes('/byok.listProviders')) {
            return fixtureResponse([]);
          }
          if (url.includes('/byok.list')) {
            return fixtureResponse(FIXTURE_KEYS);
          }
          if (url.includes('/organizations.list')) {
            return fixtureResponse([]);
          }
          throw new Error(`Read not provided by provider keys fixture: ${url}`);
        },
      }),
    ],
  });
}

function ProviderKeysManageFixture() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const [trpcClient] = useState(() => createFixtureClient());
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <ProviderKeysScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

function ProviderKeysReadonlyFixture() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} backFallback={PROFILE_TAB_HREF} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">{t('profile.providerKeys.orgDescription')}</Text>
        <Text variant="muted">{t('profile.providerKeys.viewOnly')}</Text>
        <View className="gap-3">
          {FIXTURE_KEYS.map(providerKey => (
            <ProviderKeyRow
              key={providerKey.id}
              providerKey={providerKey}
              testing={false}
              toggling={false}
              deleting={false}
              canEdit={false}
              canManage={false}
              isOrganizationKey
              onTest={() => undefined}
              onToggle={() => undefined}
              onEdit={() => undefined}
              onDelete={() => undefined}
            />
          ))}
        </View>
      </TabScreenScrollView>
    </View>
  );
}

/**
 * Development-only route for the design gate: the Provider Keys screen in its
 * management and read-only states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function ProviderKeysFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  if (state === 'readonly') {
    return <ProviderKeysReadonlyFixture />;
  }
  return <ProviderKeysManageFixture />;
}
