/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data never ships. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ModelAllowList } from '@/components/organization/model-access-lists';
import { ModelDetailsSheet } from '@/components/organization/model-details-sheet';
import { ScreenHeader } from '@/components/screen-header';
import {
  type AvailableModel,
  type ModelAccessDraft,
  type ModelRow,
} from '@/lib/organization/model-access';
import { indexAvailableModelsById } from '@/lib/organization/model-details';

const FIXTURE_STATES = ['happy', 'sparse', 'long', 'rows'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function fixtureModel({
  id,
  name,
  description = '',
  contextLength = 0,
  inputModalities = ['text'],
  outputModalities = ['text'],
  prompt = '0',
  completion = '0',
  inputCacheRead,
  inputCacheWrite,
  retiresOn,
}: Readonly<{
  id: string;
  name: string;
  description?: string;
  contextLength?: number;
  inputModalities?: readonly string[];
  outputModalities?: readonly string[];
  prompt?: string;
  completion?: string;
  inputCacheRead?: string;
  inputCacheWrite?: string;
  retiresOn?: string;
}>): AvailableModel {
  return {
    id,
    name,
    created: 0,
    description,
    architecture: {
      input_modalities: [...inputModalities],
      output_modalities: [...outputModalities],
      tokenizer: 'fixture',
    },
    top_provider: { is_moderated: false },
    pricing: {
      prompt,
      completion,
      ...(inputCacheRead === undefined ? {} : { input_cache_read: inputCacheRead }),
      ...(inputCacheWrite === undefined ? {} : { input_cache_write: inputCacheWrite }),
    },
    context_length: contextLength,
    ...(retiresOn === undefined ? {} : { retires_on: retiresOn }),
  };
}

const HAPPY_MODEL = fixtureModel({
  id: 'anthropic/claude-sonnet-4',
  name: 'Claude Sonnet 4',
  description:
    'A general-purpose model for coding, analysis and long-form writing with a large context window.',
  contextLength: 200000,
  inputModalities: ['text', 'image'],
  outputModalities: ['text'],
  prompt: '0.000003',
  completion: '0.000015',
  inputCacheRead: '0.0000003',
  inputCacheWrite: '0.00000375',
  retiresOn: '2026-11-20',
});

const SPARSE_MODEL = fixtureModel({
  id: 'org/custom-model',
  name: 'Custom model',
  description: '   ',
  contextLength: 32000,
  inputModalities: [],
  outputModalities: [],
});

const LONG_MODEL = fixtureModel({
  id: 'provider/very-long-model-name-with-extended-variant',
  name: 'Very long model name with extended variant and multi-modal support',
  description:
    'This description fills several lines inside the sheet so the design gate can verify that long model metadata wraps cleanly, stays inside the page gutter, and does not push the pricing section out of reach. It continues with another sentence to cover the full width of a narrow screen and the taller rows at a large font scale.',
  contextLength: 2000000,
  inputModalities: ['text', 'image', 'audio', 'video'],
  outputModalities: ['text', 'audio'],
  prompt: '0.000000005',
  completion: '0.000015',
  inputCacheRead: '0.0000003',
  inputCacheWrite: '0.00000375',
});

const FIXTURE_ROWS: readonly ModelRow[] = [
  { id: HAPPY_MODEL.id, name: HAPPY_MODEL.name, retiresOn: '2026-11-20' },
  { id: SPARSE_MODEL.id, name: SPARSE_MODEL.name },
  { id: LONG_MODEL.id, name: LONG_MODEL.name },
  { id: 'configured/no-metadata', name: 'configured/no-metadata' },
];

const AVAILABLE_BY_ID = indexAvailableModelsById([HAPPY_MODEL, SPARSE_MODEL, LONG_MODEL]);

const FIXTURE_DRAFT: ModelAccessDraft = {
  providerAllowList: [],
  modelAllowList: [HAPPY_MODEL.id, SPARSE_MODEL.id, LONG_MODEL.id],
};

function selectedModelFor(state: FixtureState): AvailableModel | null {
  if (state === 'happy') {
    return HAPPY_MODEL;
  }
  if (state === 'sparse') {
    return SPARSE_MODEL;
  }
  if (state === 'long') {
    return LONG_MODEL;
  }
  return null;
}

const noop = () => undefined;

/**
 * Development-only route for the organization Models tab details sheet and row
 * affordance. Release builds refuse the route so it never opens signed out.
 */
export default function OrgModelDetailsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = isFixtureState(state) ? state : 'happy';
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
      <ModelAllowList
        models={FIXTURE_ROWS}
        availableModels={AVAILABLE_BY_ID}
        draft={FIXTURE_DRAFT}
        onChange={noop}
        disabled={false}
      />
      <ModelDetailsSheet
        visible={fixtureState !== 'rows'}
        model={selectedModelFor(fixtureState)}
        onClose={noop}
      />
    </View>
  );
}
