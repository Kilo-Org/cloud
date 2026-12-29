/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ProviderDetailsView } from '@/components/organization/provider-details-sheet';
import { ScreenHeader } from '@/components/screen-header';
import {
  type ProviderDetailsPhase,
  type ProviderDetailsSnapshot,
} from '@/lib/organization/provider-details';

const FIXTURE_STATES = ['happy', 'byok', 'readonly', 'loading', 'empty', 'error'] as const;
type ProviderDetailsFixtureState = (typeof FIXTURE_STATES)[number];

function isProviderDetailsFixtureState(
  value: string | undefined
): value is ProviderDetailsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const HAPPY_PROVIDER: ProviderDetailsSnapshot['providers'][number] = {
  slug: 'anthropic',
  displayName: 'Anthropic',
  headquarters: 'US',
  byokOnly: false,
  noTraining: true,
  zdr: true,
  safetyRetention: false,
  models: [
    {
      modelId: 'anthropic/claude-sonnet-4',
      variantId: 'anthropic/claude-sonnet-4',
      modelName: 'Claude Sonnet 4',
      description: 'Fixture model',
      author: 'Anthropic',
      inputModalities: ['text'],
      outputModalities: ['text'],
      promptPrice: '$3 / 1M',
      completionPrice: '$15 / 1M',
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      openRouterRequired: false,
      inferenceRegions: ['us', 'eu'],
    },
    {
      modelId: 'anthropic/claude-haiku-3.5',
      variantId: 'anthropic/claude-haiku-3.5',
      modelName: 'Claude Haiku 3.5',
      description: 'Fixture model',
      author: 'Anthropic',
      inputModalities: ['text'],
      outputModalities: ['text'],
      promptPrice: '$0.8 / 1M',
      completionPrice: '$4 / 1M',
      noTraining: true,
      zdr: false,
      safetyRetention: true,
      openRouterRequired: true,
      inferenceRegions: ['us'],
    },
  ],
};

const BYOK_PROVIDER: ProviderDetailsSnapshot['providers'][number] = {
  slug: 'openai',
  displayName: 'OpenAI',
  headquarters: 'US',
  byokOnly: true,
  noTraining: true,
  zdr: false,
  safetyRetention: true,
  models: [
    {
      modelId: 'openai/gpt-5',
      variantId: 'openai/gpt-5',
      modelName: 'GPT-5',
      description: 'Fixture model',
      author: 'OpenAI',
      inputModalities: ['text'],
      outputModalities: ['text'],
      promptPrice: '$1.25 / 1M',
      completionPrice: '$10 / 1M',
      noTraining: true,
      zdr: false,
      safetyRetention: true,
      openRouterRequired: false,
      inferenceRegions: [],
    },
  ],
};

const HAPPY_DRAFT = {
  providerAllowList: ['anthropic'],
  modelAllowList: ['anthropic/claude-sonnet-4'],
  pendingAutoEnable: [],
};

const BYOK_DRAFT = {
  providerAllowList: ['openai'],
  modelAllowList: ['openai/gpt-5'],
  pendingAutoEnable: [],
};

type FixtureConfig = Readonly<{
  providerSlug: string;
  fallbackName: string;
  phase: ProviderDetailsPhase;
  canEdit: boolean;
  draft: typeof HAPPY_DRAFT;
  showGatewayAvailability: boolean;
}>;

function fixtureConfig(state: ProviderDetailsFixtureState): FixtureConfig {
  if (state === 'loading') {
    return {
      providerSlug: 'anthropic',
      fallbackName: 'Anthropic',
      phase: { kind: 'loading' },
      canEdit: true,
      draft: HAPPY_DRAFT,
      showGatewayAvailability: true,
    };
  }
  if (state === 'error') {
    return {
      providerSlug: 'anthropic',
      fallbackName: 'Anthropic',
      phase: { kind: 'error' },
      canEdit: true,
      draft: HAPPY_DRAFT,
      showGatewayAvailability: true,
    };
  }
  if (state === 'empty') {
    return {
      providerSlug: 'anthropic',
      fallbackName: 'Anthropic',
      phase: { kind: 'empty', reason: 'provider' },
      canEdit: true,
      draft: HAPPY_DRAFT,
      showGatewayAvailability: true,
    };
  }
  if (state === 'byok') {
    return {
      providerSlug: 'openai',
      fallbackName: 'OpenAI',
      phase: { kind: 'ready', provider: BYOK_PROVIDER },
      canEdit: true,
      draft: BYOK_DRAFT,
      showGatewayAvailability: true,
    };
  }
  return {
    providerSlug: 'anthropic',
    fallbackName: 'Anthropic',
    phase: { kind: 'ready', provider: HAPPY_PROVIDER },
    canEdit: state !== 'readonly',
    draft: HAPPY_DRAFT,
    showGatewayAvailability: true,
  };
}

/**
 * Development-only route for the design gate: the provider details sheet in its
 * happy, BYOK-only, read-only, loading, empty, and error states. The development
 * fixture path in `src/app/+native-intent.tsx` maps to it, and a release build
 * refuses the path outright.
 */
export default function ProviderDetailsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: ProviderDetailsFixtureState = isProviderDetailsFixtureState(state)
    ? state
    : 'happy';
  const config = fixtureConfig(fixtureState);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organizationModelAccess.providerDetails.title')} />
      <ProviderDetailsView
        visible
        providerSlug={config.providerSlug}
        fallbackName={config.fallbackName}
        phase={config.phase}
        showGatewayAvailability={config.showGatewayAvailability}
        canEdit={config.canEdit}
        providerToggleDisabled={!config.canEdit}
        draft={config.draft}
        onToggleProviderEnabled={() => undefined}
        onToggleModelAllowed={() => undefined}
        onSetModelsAllowed={() => undefined}
        onClose={() => undefined}
        onRetry={() => undefined}
      />
    </View>
  );
}
