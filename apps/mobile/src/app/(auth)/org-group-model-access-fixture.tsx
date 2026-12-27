import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  GroupModelAccessField,
  GroupModelAccessSheetView,
} from '@/components/organization/group-model-access-sheet';
import { type OrgGroupModelAccessDraft } from '@/components/organization/org-group-form-model';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type CatalogModel } from '@/lib/organization/model-access';

const FIXTURE_STATES = [
  'default',
  'selected',
  'sheet-loading',
  'sheet-empty',
  'sheet-error',
  'sheet-happy',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const FIXTURE_MODELS: readonly CatalogModel[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    inference_provider_ids: ['anthropic'],
  },
  {
    id: 'openai/gpt-4o',
    name: 'GPT-4o',
    inference_provider_ids: ['openai', 'azure'],
  },
  {
    id: 'google/gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    inference_provider_ids: ['google'],
  },
];

const FIXTURE_PROVIDER_NAMES = {
  anthropic: 'Anthropic',
  azure: 'Azure',
  google: 'Google',
  openai: 'OpenAI',
} satisfies Readonly<Record<string, string>>;

const DEFAULT_ACCESS: OrgGroupModelAccessDraft = {
  mode: 'default',
  modelAllowList: [],
  providerAllowList: [],
};

const SELECTED_ACCESS: OrgGroupModelAccessDraft = {
  mode: 'selected',
  modelAllowList: ['anthropic/claude-sonnet-4', 'openai/gpt-4o'],
  providerAllowList: ['anthropic', 'openai'],
};

function normalizeState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'default';
}

function initialAccess(state: FixtureState): OrgGroupModelAccessDraft {
  if (state === 'default') {
    return DEFAULT_ACCESS;
  }
  if (state === 'selected' || state === 'sheet-happy') {
    return SELECTED_ACCESS;
  }
  return { mode: 'selected', modelAllowList: [], providerAllowList: [] };
}

function sheetQuery(state: FixtureState) {
  if (state === 'sheet-loading') {
    return { isPending: true, isError: false, hasData: false, isFetching: true };
  }
  if (state === 'sheet-error') {
    return { isPending: false, isError: true, hasData: false, isFetching: false };
  }
  return { isPending: false, isError: false, hasData: true, isFetching: false };
}

function OrgGroupModelAccessFixture({ state }: Readonly<{ state: FixtureState }>) {
  const { t } = useTranslation();
  const [access, setAccess] = useState<OrgGroupModelAccessDraft>(() => initialAccess(state));
  const [sheetOpen, setSheetOpen] = useState(state.startsWith('sheet-'));
  const showsSheet = state.startsWith('sheet-');
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.groups.modelAccessLabel')} />
      <View className={SCREEN_BODY_CLASS}>
        <GroupModelAccessField
          value={access}
          onChange={setAccess}
          onOpenSheet={() => {
            setSheetOpen(true);
          }}
        />
      </View>
      {showsSheet ? (
        <GroupModelAccessSheetView
          visible={sheetOpen}
          initial={initialAccess(state)}
          onApply={setAccess}
          onClose={() => {
            setSheetOpen(false);
          }}
          models={state === 'sheet-happy' ? FIXTURE_MODELS : []}
          providerNames={state === 'sheet-happy' ? FIXTURE_PROVIDER_NAMES : {}}
          query={sheetQuery(state)}
          onRetry={() => undefined}
        />
      ) : null}
    </View>
  );
}

/**
 * Development-only route for the design gate: the group form's model access
 * selector and each state of the Models/Providers sheet. A release build
 * refuses the route outright so the fixture is never reachable while signed out.
 */
export default function OrgGroupModelAccessFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = normalizeState(state);
  return <OrgGroupModelAccessFixture key={fixtureState} state={fixtureState} />;
}
