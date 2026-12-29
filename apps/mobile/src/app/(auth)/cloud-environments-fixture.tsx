import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  type EnvironmentsListPhase,
  EnvironmentsListView,
} from '@/components/cloud-environments/environments-list-screen';
import { type CloudEnvironmentSummaryRow } from '@/lib/cloud-environments/use-cloud-environments';

const FIXTURE_STATES = ['loading', 'empty', 'happy', 'error', 'org'] as const;
type CloudEnvironmentsFixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): CloudEnvironmentsFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

const BASE_ENVIRONMENT = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  plainVarCount: 2,
  secretCount: 1,
  commandCount: 1,
  configurationRevision: 3,
  sandboxAllocation: null,
} as const;

const PERSONAL_ENVIRONMENTS: readonly CloudEnvironmentSummaryRow[] = [
  {
    ...BASE_ENVIRONMENT,
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Frontend workspace',
    platform: 'github',
    repoFullName: 'acme/web',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    ...BASE_ENVIRONMENT,
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Monorepo services',
    repositories: [
      { platform: 'github', repoFullName: 'acme/api' },
      {
        platform: 'gitlab',
        repoFullName: 'acme/shared',
        gitlabCloneUrl: 'https://gitlab.example/shared.git',
      },
    ],
  },
];

const ORGANIZATION_ENVIRONMENTS: readonly CloudEnvironmentSummaryRow[] = [
  {
    ...BASE_ENVIRONMENT,
    id: '00000000-0000-4000-8000-000000000003',
    name: 'Team release environment',
    platform: 'github',
    repoFullName: 'acme/release',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
];

function fixturePhase(state: CloudEnvironmentsFixtureState): EnvironmentsListPhase {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'empty') {
    return { kind: 'empty' };
  }
  if (state === 'error') {
    return { kind: 'error', isRetrying: false, onRetry: () => undefined };
  }
  if (state === 'org') {
    return { kind: 'rows', environments: ORGANIZATION_ENVIRONMENTS };
  }
  return { kind: 'rows', environments: PERSONAL_ENVIRONMENTS };
}

/**
 * Development-only route for the design gate: the Cloud environments list in
 * its loading, empty, happy, error and organization-scope states. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright so the fixture is never reachable
 * while signed out.
 */
export default function CloudEnvironmentsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = fixtureState(state);
  return <EnvironmentsListView key={active} phase={fixturePhase(active)} />;
}
