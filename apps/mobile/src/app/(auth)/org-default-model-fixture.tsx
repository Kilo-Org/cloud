import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DefaultModelRow, DefaultModelSheet } from '@/components/organization/default-model-sheet';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'row-global',
  'row-specific',
  'sheet-happy',
  'sheet-loading',
  'sheet-error',
  'sheet-empty',
  'sheet-saved',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const FIXTURE_MODELS = [
  { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  { id: 'openai/gpt-5', name: 'GPT-5' },
] as const;

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the organization default-model
 * row in its global and specific states, and the picker sheet across its
 * loading, error, empty, happy and saved states. A release build refuses the
 * path outright so the fixture is never reachable while signed out.
 */
export default function OrgDefaultModelFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'row-global';
  const specificModel = FIXTURE_MODELS[0].id;
  const rowCurrent =
    fixtureState === 'row-specific' ||
    fixtureState === 'sheet-happy' ||
    fixtureState === 'sheet-saved'
      ? specificModel
      : undefined;

  if (fixtureState === 'row-global' || fixtureState === 'row-specific') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
        <View className={SCREEN_BODY_CLASS}>
          <DefaultModelRow
            currentModel={rowCurrent}
            models={FIXTURE_MODELS}
            canEdit
            onPress={noop}
          />
        </View>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
      <View className={SCREEN_BODY_CLASS}>
        <DefaultModelRow currentModel={rowCurrent} models={FIXTURE_MODELS} canEdit onPress={noop} />
      </View>
      <DefaultModelSheet
        key={fixtureState}
        visible
        onClose={noop}
        currentModel={rowCurrent}
        models={fixtureState === 'sheet-empty' ? [] : FIXTURE_MODELS}
        loading={fixtureState === 'sheet-loading'}
        error={fixtureState === 'sheet-error'}
        onRetry={noop}
        canEdit
        onSave={() => Promise.resolve()}
        initialSaved={fixtureState === 'sheet-saved'}
      />
    </View>
  );
}
