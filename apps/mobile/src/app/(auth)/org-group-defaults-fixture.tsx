/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DefaultModelAccessSheet } from '@/components/organization/default-model-access-sheet';
import { ScreenHeader } from '@/components/screen-header';
import { type DefaultModelAccessPolicy } from '@/lib/organization/default-model-access-policy';

const FIXTURE_STATES = ['default', 'selected', 'readonly', 'loading', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const ALL_POLICY: DefaultModelAccessPolicy = {
  type: 'model_access',
  data: { mode: 'all' },
};

const SELECTED_POLICY: DefaultModelAccessPolicy = {
  type: 'model_access',
  data: {
    mode: 'selected',
    model_allow_list: ['anthropic/claude-sonnet-4', 'openai/gpt-5'],
    provider_allow_list: ['anthropic'],
  },
};

function normalizeState(state: string | undefined): FixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'default';
}

function fixturePolicy(state: FixtureState): DefaultModelAccessPolicy | undefined {
  if (state === 'selected') {
    return SELECTED_POLICY;
  }
  if (state === 'readonly') {
    return ALL_POLICY;
  }
  return undefined;
}

/**
 * Development-only route for the design gate: the default model-access policy
 * sheet in its unset, selected, read-only billing-manager, loading and error
 * states.
 */
export default function OrgGroupDefaultsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = normalizeState(state);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.groups')} />
      <DefaultModelAccessSheet
        visible
        onClose={() => undefined}
        policy={fixturePolicy(active)}
        isPending={active === 'loading'}
        isError={active === 'error'}
        error={active === 'error' ? new Error('Fixture failure') : null}
        isFetching={false}
        canEdit={active !== 'readonly'}
        saving={false}
        onRetry={() => undefined}
        onSave={() => undefined}
      />
    </View>
  );
}
