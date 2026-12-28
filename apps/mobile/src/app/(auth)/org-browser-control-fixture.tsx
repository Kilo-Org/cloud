/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  BrowserControlEditor,
  BrowserControlSkeleton,
} from '@/components/organization/browser-control-screen';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { TRPCProvider } from '@/lib/trpc';

const FIXTURE_STATES = ['happy', 'loading', 'unreadable', 'error', 'denied'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

const HAPPY_SETTINGS = {
  browserControl: 'playwright_only',
  browserAllowedOrigins: ['https://example.com', 'https://app.example.com:8443'],
};

const UNREADABLE_SETTINGS = {
  browserControl: 'invalid-mode',
  browserAllowedOrigins: ['https://example.com'],
};

function normalizeState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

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
        url: 'https://example.test/api/trpc',
        fetch: async (_input, init) => {
          await Promise.resolve();
          if (init?.method !== 'GET') {
            throw new Error('Browser control fixture does not allow writes');
          }
          return fixtureResponse({
            browserControl: 'allow',
            browserAllowedOrigins: [],
          });
        },
      }),
    ],
  });
}

function BrowserControlFixtureProviders({ children }: Readonly<{ children: ReactNode }>) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const [trpcClient] = useState(() => createFixtureClient());
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        {children}
      </TRPCProvider>
    </QueryClientProvider>
  );
}

function BrowserControlFixtureScreen({ state }: Readonly<{ state: FixtureState }>) {
  const { t } = useTranslation();
  const title = t('organizationBrowserControl.title');
  const subtitle = 'Acme Labs';

  if (state === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} subtitle={subtitle} />
        <BrowserControlSkeleton />
      </View>
    );
  }

  if (state === 'error') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} subtitle={subtitle} />
        <QueryError
          className="bg-background"
          message={t('organizationBrowserControl.loadError')}
          onRetry={() => undefined}
        />
      </View>
    );
  }

  if (state === 'denied') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} subtitle={subtitle} />
        <PermissionDenied
          description={t('organizationBrowserControl.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} subtitle={subtitle} />
      <TabScreenScrollView
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <BrowserControlEditor
          organizationId={FIXTURE_ORGANIZATION_ID}
          settings={state === 'unreadable' ? UNREADABLE_SETTINGS : HAPPY_SETTINGS}
          canManageBilling
          guardUnsavedChanges={false}
        />
      </TabScreenScrollView>
    </View>
  );
}

/**
 * Development-only route for the design gate: the organization Browser control
 * screen in its happy, loading, unreadable, error and denied states. The link in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function OrgBrowserControlFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = normalizeState(state);
  return (
    <BrowserControlFixtureProviders>
      <TabBarLabelContext value={null}>
        <BrowserControlFixtureScreen key={fixtureState} state={fixtureState} />
      </TabBarLabelContext>
    </BrowserControlFixtureProviders>
  );
}
