import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';

import { DefaultModelSheetView } from '@/components/organization/default-model-sheet';

const FIXTURE_STATES = [
  'pinned',
  'global',
  'org-auto',
  'empty',
  'loading',
  'error',
  'read-only',
] as const;
type OrgDefaultModelFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgDefaultModelFixtureState(
  value: string | undefined
): value is OrgDefaultModelFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const PINNED_MODEL_ID = 'anthropic/claude-sonnet-4-5';
const FIXTURE_OPTIONS: readonly { id: string; name: string }[] = [
  { id: PINNED_MODEL_ID, name: 'Claude Sonnet 4.5' },
  { id: 'openai/gpt-5', name: 'GPT-5' },
  { id: KILO_AUTO_MODEL_TIERS.organization.id, name: 'Organization Auto' },
];
const noop = () => undefined;

/**
 * Development-only route for the design gate: the organization default-model
 * sheet in each state (pinned, global default, Organization Auto, no models,
 * loading, error, and read-only). The development fixture path in
 * `design-gate-fixture-route.ts` maps to it, and a release build refuses the
 * path outright.
 */
export default function OrgDefaultModelFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isOrgDefaultModelFixtureState(state) ? state : 'pinned';

  let currentDefaultModel: string | null = PINNED_MODEL_ID;
  let options: readonly { id: string; name: string }[] = FIXTURE_OPTIONS;
  let canEdit = true;
  let isLoading = false;
  let isError = false;
  switch (fixtureState) {
    case 'global': {
      currentDefaultModel = null;
      break;
    }
    case 'org-auto': {
      currentDefaultModel = KILO_AUTO_MODEL_TIERS.organization.id;
      break;
    }
    case 'empty': {
      currentDefaultModel = null;
      options = [];
      break;
    }
    case 'loading': {
      isLoading = true;
      break;
    }
    case 'error': {
      isError = true;
      break;
    }
    case 'read-only': {
      canEdit = false;
      break;
    }
    case 'pinned': {
      currentDefaultModel = PINNED_MODEL_ID;
      break;
    }
    default: {
      break;
    }
  }

  return (
    <View className="flex-1 bg-background">
      <DefaultModelSheetView
        options={options}
        currentDefaultModel={currentDefaultModel}
        canEdit={canEdit}
        isLoading={isLoading}
        isError={isError}
        onRetry={noop}
        onSave={noop}
        onReset={noop}
        onClose={noop}
      />
    </View>
  );
}
