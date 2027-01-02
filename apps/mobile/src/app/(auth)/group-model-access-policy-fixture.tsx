/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  GroupModelAccessPolicyEditor,
  GroupModelAccessPolicySkeleton,
} from '@/components/organization/group-model-access-policy-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  type ModelAccessPolicy,
  type PolicyCatalog,
} from '@/lib/organization/group-model-access-policy';

const FIXTURE_STATES = ['happy', 'default', 'readonly', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const SAMPLE_CATALOG: PolicyCatalog = {
  providers: [
    {
      slug: 'anthropic',
      displayName: 'Anthropic',
      name: 'Anthropic',
      models: [
        {
          slug: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
          endpoint: {
            provider_display_name: 'Anthropic',
            is_free: false,
            pricing: { prompt: '0', completion: '0' },
          },
        },
        {
          slug: 'anthropic/claude-opus-4',
          name: 'Claude Opus 4',
          endpoint: {
            provider_display_name: 'Anthropic',
            is_free: false,
            pricing: { prompt: '0', completion: '0' },
          },
        },
      ],
    },
    {
      slug: 'openai',
      displayName: 'OpenAI',
      name: 'OpenAI',
      models: [
        {
          slug: 'openai/gpt-5',
          name: 'GPT-5',
          endpoint: {
            provider_display_name: 'OpenAI',
            is_free: false,
            pricing: { prompt: '0', completion: '0' },
          },
        },
      ],
    },
  ],
};

const SELECTED_POLICY: ModelAccessPolicy = {
  type: 'model_access',
  data: {
    mode: 'selected',
    model_allow_list: ['anthropic/claude-opus-4'],
    provider_allow_list: ['anthropic'],
  },
};

const EMPTY_SELECTED_POLICY: ModelAccessPolicy = {
  type: 'model_access',
  data: { mode: 'selected', model_allow_list: [], provider_allow_list: [] },
};

function normalizeState(state: string | undefined): FixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'happy';
}

function savedPolicyFor(active: FixtureState): ModelAccessPolicy | undefined {
  if (active === 'default') {
    return undefined;
  }
  return active === 'empty' ? EMPTY_SELECTED_POLICY : SELECTED_POLICY;
}

export default function GroupModelAccessPolicyFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = normalizeState(state);
  const title = t('organizationModelAccess.policy.title');
  const noopSave = () => Promise.resolve();
  if (active === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={t('organizationModelAccess.policy.subtitleDefault')}
        />
        <GroupModelAccessPolicySkeleton />
      </View>
    );
  }
  if (active === 'error') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={t('organizationModelAccess.policy.subtitleDefault')}
        />
        <QueryError
          variant="server"
          title={t('organizationModelAccess.loadError')}
          onRetry={() => undefined}
        />
      </View>
    );
  }
  const subtitle =
    active === 'happy' ? 'Engineering' : t('organizationModelAccess.policy.subtitleDefault');
  const savedPolicy = savedPolicyFor(active);
  return (
    <GroupModelAccessPolicyEditor
      key={active}
      title={title}
      subtitle={subtitle}
      target={active === 'happy' ? 'group' : 'default'}
      savedPolicy={savedPolicy}
      catalog={active === 'empty' ? { providers: [] } : SAMPLE_CATALOG}
      canEdit={active !== 'readonly'}
      onSave={noopSave}
      footerClearance="safe-area"
    />
  );
}
