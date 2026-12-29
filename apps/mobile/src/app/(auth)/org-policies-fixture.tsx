import { Redirect, useLocalSearchParams } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import {
  BrowserControlFormView,
  BrowserControlLoadingBody,
} from '@/components/organization/browser-control-screen';
import {
  LocalSessionSyncLoadingBody,
  LocalSessionSyncView,
} from '@/components/organization/local-session-sync-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'browser-loading',
  'browser-happy',
  'browser-readonly',
  'browser-unreadable',
  'browser-error',
  'sync-loading',
  'sync-happy',
  'sync-readonly',
  'sync-unreadable',
  'sync-unreadable-readonly',
  'sync-error',
] as const;
type OrgPoliciesFixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is OrgPoliciesFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

const BROWSER_SAVED_SETTINGS = {
  browserControl: 'playwright_only',
  browserAllowedOrigins: ['https://example.com'],
} as const;

const BROWSER_UNREADABLE_SETTINGS = {
  browserControl: 'invalid-mode',
  browserAllowedOrigins: ['https://example.com'],
} as const;

/**
 * Development-only route for the design gate: the organization browser-control
 * and local-session-sync policies across loading, editable, read-only,
 * unreadable and error states. The fixture path in
 * `design-gate-fixture-route.ts` maps to it, and a release build refuses it.
 */
export default function OrgPoliciesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: OrgPoliciesFixtureState = isFixtureState(state) ? state : 'browser-happy';
  const browser = fixtureState.startsWith('browser-');
  const title = browser
    ? t('organization.browserControl.title')
    : t('organization.localSessionSync.title');

  let content: ReactNode = null;
  if (fixtureState === 'browser-loading') {
    content = <BrowserControlLoadingBody />;
  } else if (fixtureState === 'browser-error') {
    content = (
      <QueryError
        className="bg-background"
        message={t('organization.browserControl.loadError')}
        onRetry={noop}
        placement="top"
      />
    );
  } else if (browser) {
    content = (
      <BrowserControlFormView
        settings={
          fixtureState === 'browser-unreadable'
            ? BROWSER_UNREADABLE_SETTINGS
            : BROWSER_SAVED_SETTINGS
        }
        readonly={fixtureState === 'browser-readonly'}
        onSave={noop}
      />
    );
  } else if (fixtureState === 'sync-loading') {
    content = <LocalSessionSyncLoadingBody />;
  } else if (fixtureState === 'sync-error') {
    content = (
      <QueryError
        className="bg-background"
        message={t('organization.localSessionSync.loadError')}
        onRetry={noop}
        placement="top"
      />
    );
  } else {
    content = (
      <LocalSessionSyncView
        value={
          fixtureState === 'sync-unreadable' || fixtureState === 'sync-unreadable-readonly'
            ? null
            : 'allow'
        }
        readonly={fixtureState === 'sync-readonly' || fixtureState === 'sync-unreadable-readonly'}
        onSave={noop}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} />
      <DetailScreenScrollView
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {content}
      </DetailScreenScrollView>
    </View>
  );
}
