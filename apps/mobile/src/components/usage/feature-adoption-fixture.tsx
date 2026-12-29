/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { type FeatureAdoptionCheck } from './feature-adoption';
import { OrgFeatureAdoptionView } from './feature-adoption-section';

const STATES = ['happy', 'all-adopted', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_CHECKS: readonly FeatureAdoptionCheck[] = [
  {
    key: 'source-control-integration',
    title: 'Source control connected',
    description:
      'Connect GitHub or GitLab to bring repositories and development workflows into Kilo.',
    adopted: false,
    adoptedLabel: 'Connected',
    notAdoptedLabel: 'Not connected',
    actionLabel: 'Connect source control',
    actionUrl: '/organizations/org-fixture/integrations',
  },
  {
    key: 'code-reviewer',
    title: 'Code Reviewer enabled',
    description: 'Run AI assisted reviews on pull requests or merge requests.',
    adopted: false,
    adoptedLabel: 'Enabled',
    notAdoptedLabel: 'Not enabled',
    actionLabel: 'Enable Code Reviewer',
    actionUrl: '/organizations/org-fixture/code-reviews',
  },
  {
    key: 'security-agent',
    title: 'Security Agent enabled',
    description: 'Monitor repositories for Security Findings and remediation opportunities.',
    adopted: false,
    adoptedLabel: 'Enabled',
    notAdoptedLabel: 'Not enabled',
    actionLabel: 'Enable Security Agent',
    actionUrl: '/organizations/org-fixture/security-agent/config',
  },
  {
    key: 'team-integration',
    title: 'Team workflow connected',
    description: 'Connect Slack, Discord, or Linear to bring Kilo into your team workflow.',
    adopted: false,
    adoptedLabel: 'Connected',
    notAdoptedLabel: 'Not connected',
    actionLabel: 'Connect an integration',
    actionUrl: '/organizations/org-fixture/integrations',
  },
  {
    key: 'cloud-agent-used',
    title: 'Cloud Agent',
    description: 'Start a Cloud Agent session for organization development work.',
    adopted: false,
    adoptedLabel: 'Used',
    notAdoptedLabel: 'Not used',
    actionLabel: 'Start with Cloud Agent',
    actionUrl: '/organizations/org-fixture/cloud',
  },
];

const HAPPY_ADOPTED_KEYS = new Set<FeatureAdoptionCheck['key']>([
  'source-control-integration',
  'team-integration',
]);

function withAdopted(check: FeatureAdoptionCheck, adopted: boolean): FeatureAdoptionCheck {
  return { ...check, adopted };
}

const HAPPY_CHECKS = FIXTURE_CHECKS.map(check =>
  withAdopted(check, HAPPY_ADOPTED_KEYS.has(check.key))
);

const ALL_ADOPTED_CHECKS = FIXTURE_CHECKS.map(check => withAdopted(check, true));

const EMPTY_CHECKS: readonly FeatureAdoptionCheck[] = [];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureChecks(active: FixtureState): readonly FeatureAdoptionCheck[] | undefined {
  if (active === 'happy') {
    return HAPPY_CHECKS;
  }
  if (active === 'all-adopted') {
    return ALL_ADOPTED_CHECKS;
  }
  if (active === 'empty') {
    return EMPTY_CHECKS;
  }
  return undefined;
}

/**
 * Development-only renderer for the feature adoption section. Each design-gate
 * link selects one still state (`happy`, `all-adopted`, `loading`, `empty`,
 * `error`) without a backend.
 */
export function FeatureAdoptionFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const checks = fixtureChecks(active);
  const data = checks === undefined ? undefined : { checks };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.orgTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <OrgFeatureAdoptionView
          organizationId="org-fixture"
          data={data}
          error={active === 'error' ? FIXTURE_ERROR : null}
          isFetching={false}
          onRetry={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
