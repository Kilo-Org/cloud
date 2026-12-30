/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type FeatureAdoptionCheck } from '@/components/usage/feature-adoption';
import { FeatureAdoptionView } from '@/components/usage/feature-adoption-section';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const STATES = ['loading', 'empty', 'error', 'happy'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

const FIXTURE_CHECKS: readonly FeatureAdoptionCheck[] = [
  {
    key: 'source-control-integration',
    title: 'Source control connected',
    description:
      'Connect GitHub or GitLab to bring repositories and development workflows into Kilo.',
    adopted: true,
    adoptedLabel: 'Connected',
    notAdoptedLabel: 'Not connected',
    actionLabel: 'Manage integrations',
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
    adopted: true,
    adoptedLabel: 'Enabled',
    notAdoptedLabel: 'Not enabled',
    actionLabel: 'Review settings',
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
    adopted: true,
    adoptedLabel: 'Used',
    notAdoptedLabel: 'Not used',
    actionLabel: 'View Cloud Agent',
    actionUrl: '/organizations/org-fixture/cloud',
  },
];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

/**
 * Development-only route for the design gate: the organization feature
 * adoption section in its loading, empty, error and happy states.
 */
export default function FeatureAdoptionFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = normalizeState(state);
  let checks: readonly FeatureAdoptionCheck[] | undefined = undefined;
  if (active === 'happy') {
    checks = FIXTURE_CHECKS;
  } else if (active === 'empty') {
    checks = [];
  }
  const error = active === 'error' ? FIXTURE_ERROR : null;
  const isPending = active === 'loading';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.orgTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <FeatureAdoptionView
          organizationId={FIXTURE_ORGANIZATION_ID}
          checks={checks}
          error={error}
          isPending={isPending}
          isFetching={false}
          onRetry={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
