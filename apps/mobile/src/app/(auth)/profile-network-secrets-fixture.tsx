/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import {
  ProfileNetworkSecretSheet,
  ProfileNetworkSecretsSection,
} from '@/components/profiles/profile-network-secrets-sheet';
import { type NetworkSecretRow } from '@/components/profiles/profile-variables-model';
import { VariablesSkeleton } from '@/components/profiles/profile-variables-rows';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { KeyRound, Plus } from '@/components/ui/icons';
import { MAX_PROFILE_VARS } from '@/lib/agent-profile-forms';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const STATES = ['loading', 'empty', 'happy', 'sheet', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ROWS: readonly NetworkSecretRow[] = [
  { key: 'SENTRY_AUTH_TOKEN', allowedHosts: ['sentry.io', 'us.sentry.io'] },
  { key: 'NPM_TOKEN', allowedHosts: ['registry.npmjs.org'] },
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

const noop = () => undefined;

/**
 * Development-only renderer for the profile network secrets section and its
 * add/replace sheet. Each design-gate link selects one still state without a
 * backend; a release build refuses the path outright.
 */
export default function ProfileNetworkSecretsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = normalizeState(state);
  const rows: readonly NetworkSecretRow[] =
    active === 'empty' || active === 'loading' ? [] : FIXTURE_ROWS;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profiles.variablesTitle')} />
      {active === 'error' ? (
        <QueryError
          variant="server"
          placement="center"
          title={t('profiles.variablesLoadFailed')}
          onRetry={noop}
        />
      ) : (
        <DetailScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          {active === 'loading' ? <VariablesSkeleton /> : null}
          {active === 'loading' ? null : (
            <>
              <EmptyState
                icon={KeyRound}
                title={t('profiles.variablesEmpty')}
                description={null}
                placement="top"
                align="start"
                action={
                  <StateAction label={t('profiles.addVariable')} icon={Plus} onPress={noop} />
                }
              />
              <ProfileNetworkSecretsSection
                rows={rows}
                canManage
                atVariableCap={rows.length >= MAX_PROFILE_VARS}
                isDeleting={false}
                onAdd={noop}
                onEdit={noop}
                onDelete={noop}
              />
            </>
          )}
        </DetailScreenScrollView>
      )}
      {active === 'sheet' ? (
        <ProfileNetworkSecretSheet
          visible
          onClose={noop}
          secret={FIXTURE_ROWS[0] ?? null}
          existingKeys={FIXTURE_ROWS.map(row => row.key)}
          networkSecretCount={FIXTURE_ROWS.length}
          isSaving={false}
          onSave={() => Promise.resolve(true)}
        />
      ) : null}
    </View>
  );
}
