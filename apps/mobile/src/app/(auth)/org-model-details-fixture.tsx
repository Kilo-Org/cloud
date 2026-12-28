import { Redirect, useLocalSearchParams } from 'expo-router';

import { ModelDetailsSheet } from '@/components/organization/model-details-sheet';
import { type AvailableModel, type ModelRow } from '@/lib/organization/model-access';
import { type ModelsByProviderResult } from '@/lib/organization/model-details';

const FIXTURE_STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_MODEL: ModelRow = {
  id: 'acme/model',
  name: 'Acme Model',
};

const FIXTURE_AVAILABLE_MODEL: AvailableModel = {
  id: 'acme/model',
  name: 'Acme Model',
  created: 0,
  description: 'A fixture model with image input and a shared context window.',
  architecture: {
    input_modalities: ['text', 'image'],
    output_modalities: ['text'],
    tokenizer: 'fixture',
  },
  top_provider: { is_moderated: false },
  pricing: { prompt: '0', completion: '0' },
  context_length: 200_000,
  inference_provider_ids: ['acme-cloud', 'acme-byok'],
};

const FIXTURE_PROVIDER_DETAILS: ModelsByProviderResult = {
  providers: [
    {
      slug: 'acme-cloud',
      displayName: 'Acme Cloud',
      byokOnly: false,
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      models: [
        {
          modelId: 'acme/model',
          variantId: 'acme/model',
          modelName: 'Acme Model',
          description: 'A fixture model with image input and a shared context window.',
          author: 'acme',
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          promptPrice: '$3.00/1M',
          completionPrice: '$15.00/1M',
          noTraining: true,
          zdr: true,
          safetyRetention: false,
          openRouterRequired: false,
          inferenceRegions: ['eu', 'us'],
        },
      ],
    },
    {
      slug: 'acme-byok',
      displayName: 'Acme BYOK',
      byokOnly: true,
      noTraining: true,
      zdr: false,
      safetyRetention: false,
      models: [
        {
          modelId: 'acme/model',
          variantId: 'acme/model:free',
          modelName: 'Acme Model',
          description: 'A fixture offering billed by the provider.',
          author: 'acme',
          inputModalities: ['text'],
          outputModalities: ['text'],
          promptPrice: '$0.00/1M',
          completionPrice: '$0.00/1M',
          noTraining: true,
          zdr: false,
          safetyRetention: false,
          openRouterRequired: true,
          inferenceRegions: [],
        },
      ],
    },
  ],
};

const EMPTY_PROVIDER_DETAILS: ModelsByProviderResult = { providers: [] };
const ENABLED_PROVIDERS = new Set(['acme-cloud', 'acme-byok']);
const noop = () => undefined;

function fixtureProviderDetails(fixtureState: FixtureState): ModelsByProviderResult | undefined {
  if (fixtureState === 'happy') {
    return FIXTURE_PROVIDER_DETAILS;
  }
  if (fixtureState === 'empty') {
    return EMPTY_PROVIDER_DETAILS;
  }
  return undefined;
}

/**
 * Development-only route for the design gate: the organization model details
 * sheet in its happy, loading, empty and error states. A release build refuses
 * the path outright so the fixture is never reachable while signed out.
 */
export default function OrgModelDetailsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  const availableModels = fixtureState === 'empty' ? [] : [FIXTURE_AVAILABLE_MODEL];
  const providerDetails = fixtureProviderDetails(fixtureState);

  return (
    <ModelDetailsSheet
      model={FIXTURE_MODEL}
      availableModels={availableModels}
      providerDetails={providerDetails}
      providerDetailsIsPending={fixtureState === 'loading'}
      providerDetailsIsError={fixtureState === 'error'}
      providerDetailsIsFetching={fixtureState === 'loading'}
      onRetryProviderDetails={noop}
      showGatewayAvailability
      disabled={false}
      modelEnabled
      modelExempt={false}
      enabledProviderSlugs={ENABLED_PROVIDERS}
      onToggleModel={noop}
      onToggleProvider={noop}
      onClose={noop}
    />
  );
}
