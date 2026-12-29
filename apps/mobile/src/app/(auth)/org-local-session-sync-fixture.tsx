import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { LocalSessionSyncScreenView } from '@/components/organization/local-session-sync-screen';

const FIXTURE_STATES = [
  'loading',
  'error',
  'empty',
  'admin-allow',
  'admin-deny',
  'member-readonly',
  'unreadable-admin',
  'unreadable-readonly',
  'trial-readonly',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const FIXTURE_ORGANIZATION_NAME = 'Acme Labs';
const noop = () => undefined;

function fixtureView(state: FixtureState, title: string) {
  if (state === 'loading') {
    return <LocalSessionSyncScreenView title={title} phase={{ kind: 'loading' }} />;
  }
  if (state === 'error') {
    return (
      <LocalSessionSyncScreenView
        title={title}
        organizationName={FIXTURE_ORGANIZATION_NAME}
        phase={{ kind: 'error', onRetry: noop, isRetrying: false }}
      />
    );
  }
  if (state === 'empty') {
    return (
      <LocalSessionSyncScreenView
        title={title}
        organizationName={FIXTURE_ORGANIZATION_NAME}
        phase={{ kind: 'unavailable' }}
      />
    );
  }

  const unreadable = state === 'unreadable-admin' || state === 'unreadable-readonly';
  const readonly = state === 'member-readonly' || state === 'unreadable-readonly';
  let localSessionSync: 'allow' | 'deny' | null = 'allow';
  if (state === 'admin-deny') {
    localSessionSync = 'deny';
  } else if (unreadable) {
    localSessionSync = null;
  }
  return (
    <LocalSessionSyncScreenView
      title={title}
      organizationName={FIXTURE_ORGANIZATION_NAME}
      phase={{
        kind: 'form',
        organizationId: FIXTURE_ORGANIZATION_ID,
        localSessionSync,
        canManage: !readonly,
        isTrialExpiredForEnforcement: state === 'trial-readonly',
      }}
    />
  );
}

/**
 * Development-only route for the design gate: the local session sync policy
 * screen in its loading, error, empty, editable, read-only, unreadable and
 * trial-locked states. The development fixture path in
 * `design-gate-fixture-route.ts` maps to it, and a release build refuses the
 * path outright.
 */
export default function OrgLocalSessionSyncFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'admin-allow';
  return fixtureView(fixtureState, t('organizationLocalSessionSync.title'));
}
