import { Redirect, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ProfileVariablesScreenView } from '@/components/profiles/profile-variables-screen';
import { type ProfileVarSource } from '@/components/profiles/profile-variables-model';
import { ScreenHeader } from '@/components/screen-header';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error', 'adding', 'read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const HAPPY_VARS: readonly ProfileVarSource[] = [
  { key: 'API_KEY', value: '***', isSecret: true, delivery: 'env' },
  { key: 'NODE_ENV', value: 'production', isSecret: false, delivery: 'env' },
  {
    key: 'NPM_TOKEN',
    value: '***',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['npm.pkg.github.com', 'registry.npmjs.org'],
    locations: ['header'],
  },
  {
    key: 'SENTRY_AUTH_TOKEN',
    value: '***',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['sentry.io', 'us.sentry.io'],
    locations: ['header'],
  },
];

const EMPTY_VARS: readonly ProfileVarSource[] = [];

const ERROR_VIEW = {
  variant: 'server',
  showRetry: true,
  titleKey: 'profiles.loadFailed',
  descriptionKey: null,
} as const;

const noop = () => undefined;

/**
 * Development-only route for the design gate: the Profile Variables screen in
 * its happy, empty, loading, error, adding and read-only states. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright.
 */
export default function ProfileVariablesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [networkEditingKey, setNetworkEditingKey] = useState<string | null>(
    fixtureState === 'adding' ? '' : null
  );
  useEffect(() => {
    setEditingKey(null);
    setNetworkEditingKey(fixtureState === 'adding' ? '' : null);
  }, [fixtureState]);

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const vars = fixtureState === 'empty' || fixtureState === 'loading' ? EMPTY_VARS : HAPPY_VARS;
  const permission = fixtureState === 'read-only' ? 'read-only' : 'allowed';

  return (
    <TabBarLabelContext value={null}>
      <ProfileVariablesScreenView
        header={<ScreenHeader title={t('profiles.variablesTitle')} />}
        profileId={`profile-variables-fixture-${fixtureState}`}
        permission={permission}
        vars={vars}
        isLoading={fixtureState === 'loading'}
        errorView={fixtureState === 'error' ? ERROR_VIEW : null}
        isRefetching={false}
        onRetry={noop}
        editingKey={editingKey}
        networkEditingKey={networkEditingKey}
        isSaving={false}
        isDeleting={false}
        onStartAddVariable={() => {
          setEditingKey('');
        }}
        onStartEditVariable={setEditingKey}
        onCloseVariableEditor={() => {
          setEditingKey(null);
        }}
        onSaveVariable={() => {
          setEditingKey(null);
          return Promise.resolve(true);
        }}
        onConfirmDeleteVariable={noop}
        onStartAddNetworkSecret={() => {
          setNetworkEditingKey('');
        }}
        onStartReplaceNetworkSecret={setNetworkEditingKey}
        onCloseNetworkEditor={() => {
          setNetworkEditingKey(null);
        }}
        onSaveNetworkSecret={() => {
          setNetworkEditingKey(null);
          return Promise.resolve(true);
        }}
        onConfirmDeleteNetworkSecret={noop}
      />
    </TabBarLabelContext>
  );
}
