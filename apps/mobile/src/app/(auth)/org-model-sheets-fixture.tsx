/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DefaultModelSheetView } from '@/components/organization/default-model-sheet';
import { ModelDetailsSheetView } from '@/components/organization/model-details-sheet';
import { ScreenHeader } from '@/components/screen-header';
import {
  defaultModelOptions,
  type ModelDetailsProjection,
  projectModelDetails,
} from '@/lib/organization/model-details';

const FIXTURE_STATES = [
  'default-model-happy',
  'default-model-empty',
  'default-model-loading',
  'default-model-error',
  'model-details-happy',
  'model-details-empty',
  'model-details-loading',
  'model-details-error',
] as const;

type OrgModelSheetsFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgModelSheetsFixtureState(
  value: string | undefined
): value is OrgModelSheetsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_MODEL_ID = 'anthropic/claude-sonnet-4';
type FixtureRegion = 'us' | 'eu' | 'au' | 'jp';
const US_EU_REGIONS: FixtureRegion[] = ['us', 'eu'];
const US_REGION: FixtureRegion[] = ['us'];

const FIXTURE_DEFAULT_MODELS = [
  { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  { id: 'openai/gpt-4.1', name: 'GPT-4.1' },
  { id: 'kilo-auto/org', name: 'Organization Auto' },
] as const;

const FIXTURE_PROVIDER_DETAILS = {
  providers: [
    {
      slug: 'anthropic',
      displayName: 'Anthropic',
      byokOnly: false,
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      models: [
        {
          modelId: FIXTURE_MODEL_ID,
          variantId: FIXTURE_MODEL_ID,
          modelName: 'Claude Sonnet 4',
          description: 'A fixture model description for the model details sheet.',
          author: 'Anthropic',
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          promptPrice: '$3 / 1M',
          completionPrice: '$15 / 1M',
          noTraining: true,
          zdr: true,
          safetyRetention: false,
          openRouterRequired: true,
          inferenceRegions: US_EU_REGIONS,
        },
      ],
    },
    {
      slug: 'amazon-bedrock',
      displayName: 'Amazon Bedrock',
      byokOnly: true,
      noTraining: true,
      zdr: true,
      safetyRetention: true,
      models: [
        {
          modelId: FIXTURE_MODEL_ID,
          variantId: `${FIXTURE_MODEL_ID}:bedrock`,
          modelName: 'Claude Sonnet 4',
          description: 'A fixture model description for the model details sheet.',
          author: 'Anthropic',
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
          promptPrice: '$0 / 1M',
          completionPrice: '$0 / 1M',
          noTraining: true,
          zdr: true,
          safetyRetention: true,
          openRouterRequired: false,
          inferenceRegions: US_REGION,
        },
      ],
    },
  ],
};

const FIXTURE_AVAILABLE_MODELS = [
  {
    id: FIXTURE_MODEL_ID,
    context_length: 200_000,
  },
] as const;

const HAPPY_MODEL_DETAILS = projectModelDetails({
  modelId: FIXTURE_MODEL_ID,
  providerDetails: FIXTURE_PROVIDER_DETAILS,
  availableModels: FIXTURE_AVAILABLE_MODELS,
});

const EMPTY_MODEL_DETAILS = projectModelDetails({
  modelId: FIXTURE_MODEL_ID,
  providerDetails: { providers: [] },
  availableModels: FIXTURE_AVAILABLE_MODELS,
});

const FIXTURE_MODEL = { id: FIXTURE_MODEL_ID, name: 'Claude Sonnet 4' } as const;

const noop = () => undefined;

/**
 * Development-only route for the design gate: the organization default-model
 * and model-details sheets in their loading, empty, error and happy states.
 */
export default function OrgModelSheetsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = isOrgModelSheetsFixtureState(state) ? state : 'default-model-happy';
  const defaultModel = active.startsWith('default-model-');
  let defaultModelPhase: 'loading' | 'error' | 'ready' = 'ready';
  if (active === 'default-model-loading') {
    defaultModelPhase = 'loading';
  } else if (active === 'default-model-error') {
    defaultModelPhase = 'error';
  }
  const defaultModelCandidates =
    active === 'default-model-empty' ||
    active === 'default-model-loading' ||
    active === 'default-model-error'
      ? []
      : defaultModelOptions(FIXTURE_DEFAULT_MODELS);

  let modelDetailsPhase: 'loading' | 'error' | 'empty' | 'ready' = 'ready';
  if (active === 'model-details-loading') {
    modelDetailsPhase = 'loading';
  } else if (active === 'model-details-error') {
    modelDetailsPhase = 'error';
  } else if (active === 'model-details-empty') {
    modelDetailsPhase = 'empty';
  }
  let modelDetails: ModelDetailsProjection = { metadata: null, offerings: [] };
  if (active === 'model-details-happy') {
    modelDetails = HAPPY_MODEL_DETAILS;
  } else if (active === 'model-details-empty') {
    modelDetails = EMPTY_MODEL_DETAILS;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
      {defaultModel ? (
        <DefaultModelSheetView
          visible
          currentDefaultModel={
            active === 'default-model-empty' ? undefined : 'anthropic/claude-sonnet-4'
          }
          candidates={defaultModelCandidates}
          phase={defaultModelPhase}
          selectedModel={active === 'default-model-happy' ? 'openai/gpt-4.1' : ''}
          canEdit
          saving={false}
          onSelectModel={noop}
          onSave={noop}
          onReset={noop}
          onRetry={noop}
          onClose={noop}
        />
      ) : (
        <ModelDetailsSheetView
          visible
          model={FIXTURE_MODEL}
          phase={modelDetailsPhase}
          details={modelDetails}
          modelAllowed
          enabledProviderSlugs={new Set(['anthropic'])}
          controlsDisabled={false}
          onModelAllowedChange={noop}
          onProviderEnabledChange={noop}
          onRetry={noop}
          onClose={noop}
        />
      )}
    </View>
  );
}
