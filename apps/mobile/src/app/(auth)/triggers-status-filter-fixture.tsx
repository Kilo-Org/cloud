import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  type TriggersListState,
  TriggersListView,
  type TriggersStatusFilter,
} from '@/components/cloud-triggers/triggers-list-screen';
import { type CloudTriggerListRow } from '@/lib/cloud-triggers/trigger-draft';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

type TriggersStatusFilterFixtureState =
  | 'all'
  | 'active'
  | 'inactive'
  | 'filtered-empty'
  | 'loading';

const FIXTURE_STATES = ['all', 'active', 'inactive', 'filtered-empty', 'loading'] as const;

function isTriggersStatusFilterFixtureState(
  value: string | undefined
): value is TriggersStatusFilterFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const ACTIVE_TRIGGER: CloudTriggerListRow = {
  id: 'trigger-fixture-active',
  triggerId: 'fixture-active-trigger',
  targetType: 'cloud_agent',
  githubRepo: 'owner/repo',
  kiloclawInstanceId: null,
  isActive: true,
  activationMode: 'webhook',
  cronExpression: null,
  cronTimezone: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  inboundUrl: 'https://Inbound.example/fixture-active-trigger',
  canEdit: true,
  canEditReason: null,
};

const INACTIVE_TRIGGER: CloudTriggerListRow = {
  id: 'trigger-fixture-inactive',
  triggerId: 'fixture-inactive-trigger',
  targetType: 'cloud_agent',
  githubRepo: null,
  kiloclawInstanceId: null,
  isActive: false,
  activationMode: 'scheduled',
  cronExpression: '0 9 * * *',
  cronTimezone: 'UTC',
  createdAt: '2026-01-02T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  inboundUrl: 'https://Inbound.example/fixture-inactive-trigger',
  canEdit: false,
  canEditReason: 'creator_run',
};

type TriggersStatusFilterFixtureProps = Readonly<{
  state: TriggersListState;
  initialFilter: TriggersStatusFilter;
}>;

function fixtureProps(state: TriggersStatusFilterFixtureState): TriggersStatusFilterFixtureProps {
  if (state === 'loading') {
    return {
      state: { kind: 'loading' },
      initialFilter: 'all',
    };
  }
  if (state === 'all') {
    return {
      state: { kind: 'rows', triggers: [ACTIVE_TRIGGER, INACTIVE_TRIGGER] },
      initialFilter: 'all',
    };
  }
  if (state === 'active') {
    return {
      state: { kind: 'rows', triggers: [ACTIVE_TRIGGER, INACTIVE_TRIGGER] },
      initialFilter: 'active',
    };
  }
  if (state === 'inactive') {
    return {
      state: { kind: 'rows', triggers: [ACTIVE_TRIGGER, INACTIVE_TRIGGER] },
      initialFilter: 'inactive',
    };
  }
  return {
    state: { kind: 'rows', triggers: [ACTIVE_TRIGGER] },
    initialFilter: 'inactive',
  };
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the Cloud Agent triggers list
 * status filter against fixed rows. The development fixture path maps to it
 * through `design-gate-fixture-route.ts`, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function TriggersStatusFilterFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: TriggersStatusFilterFixtureState = isTriggersStatusFilterFixtureState(state)
    ? state
    : 'all';
  const props = fixtureProps(fixtureState);
  return (
    <TabBarLabelContext value={null}>
      <TriggersListView
        key={fixtureState}
        state={props.state}
        initialFilter={props.initialFilter}
        onNew={noop}
        onOpen={noop}
        onToggle={noop}
        onRetry={noop}
      />
    </TabBarLabelContext>
  );
}
