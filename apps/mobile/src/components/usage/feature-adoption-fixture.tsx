/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { type FeatureAdoption, type FeatureAdoptionCheck } from './feature-adoption';
import { FeatureAdoptionView } from './feature-adoption-section';

const STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function fixtureCheck(key: FeatureAdoptionCheck['key'], adopted: boolean): FeatureAdoptionCheck {
  return {
    key,
    title: key,
    description: key,
    adopted,
    adoptedLabel: key,
    notAdoptedLabel: key,
    actionLabel: key,
    actionUrl: key,
  };
}

const HAPPY: FeatureAdoption = {
  checks: [
    fixtureCheck('source-control-integration', true),
    fixtureCheck('code-reviewer', true),
    fixtureCheck('security-agent', false),
    fixtureCheck('team-integration', false),
    fixtureCheck('cloud-agent-used', true),
  ],
};

const EMPTY: FeatureAdoption = { checks: [] };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureData(active: FixtureState): FeatureAdoption | undefined {
  if (active === 'happy') {
    return HAPPY;
  }
  if (active === 'empty') {
    return EMPTY;
  }
  return undefined;
}

/**
 * Development-only renderer for the feature adoption section. Each design-gate
 * link selects one still state (`happy`, `loading`, `empty`, `error`) without
 * touching a backend.
 */
export function FeatureAdoptionFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.orgTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <FeatureAdoptionView
          organizationId="org-fixture"
          data={fixtureData(active)}
          error={active === 'error' ? FIXTURE_ERROR : null}
          isFetching={false}
          onRetry={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
