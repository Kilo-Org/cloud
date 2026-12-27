/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { BrowserControlView } from '@/components/organization/browser-control-screen';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const FIXTURE_STATES = ['happy', 'unreadable', 'loading', 'error', 'denied'] as const;

type OrgBrowserControlFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgBrowserControlFixtureState(
  value: string | undefined
): value is OrgBrowserControlFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_SETTINGS = {
  browserControl: 'playwright_only',
  browserAllowedOrigins: ['https://example.com', 'https://app.example.test'],
};

const UNREADABLE_SETTINGS = {
  browserControl: 'not-a-mode',
  browserAllowedOrigins: ['https://example.com', 'https://app.example.test:8443'],
};

function viewStateFor(state: OrgBrowserControlFixtureState): 'ready' | 'loading' | 'error' {
  if (state === 'loading') {
    return 'loading';
  }
  if (state === 'error') {
    return 'error';
  }
  return 'ready';
}

/**
 * Development-only route for the design gate: the Browser Control screen in its
 * happy, unreadable-repair, loading, error and permission-denied states. The
 * development path in `src/app/+native-intent.tsx` maps to it, and a release
 * build refuses the path outright.
 */
export default function OrgBrowserControlFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isOrgBrowserControlFixtureState(state) ? state : 'happy';

  return (
    <BrowserControlView
      title={t('organizationBrowserControl.title')}
      subtitle="Example Organization"
      backFallback={ORGANIZATION_HUB_PATH}
      allowed={fixtureState !== 'denied'}
      state={viewStateFor(fixtureState)}
      settings={fixtureState === 'unreadable' ? UNREADABLE_SETTINGS : FIXTURE_SETTINGS}
      onRetry={() => undefined}
      onSave={() => Promise.resolve()}
    />
  );
}
