import { Redirect, useLocalSearchParams } from 'expo-router';

import { OrganizationSetupChecklistView } from '@/components/organization/setup-checklist-screen';
import { organizationSetupProgress } from '@/lib/organization-onboarding';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

const FIXTURE_STATES = ['loading', 'incomplete', 'completed', 'error'] as const;

type FixtureState = (typeof FIXTURE_STATES)[number];

const FIXTURE_INCOMPLETE = {
  steps: [
    { key: 'source-control' as const, done: true },
    { key: 'code-reviewer' as const, done: false },
    { key: 'invite-team' as const, done: false },
  ],
  completedCount: 1,
  totalCount: 3,
  connectedPlatform: 'github' as const,
};

const FIXTURE_COMPLETE = {
  steps: [
    { key: 'source-control' as const, done: true },
    { key: 'code-reviewer' as const, done: true },
    { key: 'invite-team' as const, done: true },
  ],
  completedCount: 3,
  totalCount: 3,
  connectedPlatform: 'github' as const,
};

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function fixtureProgress(state: FixtureState) {
  if (state === 'incomplete') {
    return organizationSetupProgress(FIXTURE_INCOMPLETE);
  }
  if (state === 'completed') {
    return organizationSetupProgress(FIXTURE_COMPLETE);
  }
  return undefined;
}

const noop = (): void => undefined;

/**
 * Development-only route for the design gate: renders the organization setup
 * checklist in its loading, incomplete, completed, and error states without a
 * backend. The development fixture path in `src/app/+native-intent.tsx` maps
 * to it, and a release build refuses the path outright.
 */
export default function OrganizationSetupFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'loading';
  const progress = fixtureProgress(fixtureState);

  return (
    <TabBarLabelContext value={null}>
      <OrganizationSetupChecklistView
        isLoading={fixtureState === 'loading'}
        isError={fixtureState === 'error'}
        isRetrying={false}
        progress={progress}
        connectedPlatform="github"
        enablingCodeReviewer={false}
        onRetry={noop}
        onOpenIntegrations={noop}
        onEnableCodeReviewer={noop}
        onOpenInviteMember={noop}
        onOpenHub={noop}
      />
    </TabBarLabelContext>
  );
}
