/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { Platform, View } from 'react-native';

import { OrganizationRequestLogsView } from '@/components/organization/request-logs-screen';
import { type OrgEnkryptUsageEntry } from '@/lib/hooks/use-org-billing-queries';

const FIXTURE_STATES = ['happy', 'empty', 'filtered-empty', 'loading', 'error'] as const;
type RequestLogsGuardrailsFixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): RequestLogsGuardrailsFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

const FIXTURE_WINDOW_END_MS = 1_798_545_600_000;
const noop = () => undefined;

const FIXTURE_ROWS: readonly OrgEnkryptUsageEntry[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    created_at: '2026-12-29T11:52:00.000Z',
    user: {
      id: '00000000-0000-4000-8000-000000000011',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    },
    session_id: '00000000-0000-4000-8000-000000000021',
    request_id: '00000000-0000-4000-8000-000000000031',
    requested_model: 'anthropic/claude-sonnet-4',
    outcome: 'allowed',
    fired_detectors: [],
    guardrail: 'input',
    charged_microdollars: 4_800,
    latency_ms: 86,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    created_at: '2026-12-29T11:36:00.000Z',
    user: {
      id: '00000000-0000-4000-8000-000000000012',
      name: 'Grace Hopper',
      email: 'grace@example.com',
    },
    session_id: null,
    request_id: '00000000-0000-4000-8000-000000000032',
    requested_model: 'openai/gpt-5',
    outcome: 'flagged',
    fired_detectors: ['pii'],
    guardrail: 'input',
    charged_microdollars: 12_500,
    latency_ms: 1_240,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    created_at: '2026-12-29T11:10:00.000Z',
    user: {
      id: '00000000-0000-4000-8000-000000000013',
      name: 'Alan Turing',
      email: 'alan@example.com',
    },
    session_id: '00000000-0000-4000-8000-000000000023',
    request_id: null,
    requested_model: 'google/gemini-2.5-pro',
    outcome: 'blocked',
    fired_detectors: ['injection_attack'],
    guardrail: 'input',
    charged_microdollars: 9_200,
    latency_ms: 320,
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    created_at: '2026-12-29T10:40:00.000Z',
    user: {
      id: '00000000-0000-4000-8000-000000000014',
      name: '',
      email: 'katherine-johnson@example.com',
    },
    session_id: null,
    request_id: '00000000-0000-4000-8000-000000000034',
    requested_model: 'anthropic/claude-haiku-4',
    outcome: 'error',
    fired_detectors: [],
    guardrail: 'output',
    charged_microdollars: 0,
    latency_ms: null,
  },
];

/**
 * Development-only route for the design gate: the Guardrails tab of the
 * organization request logs against fixed answers. The development fixture
 * path in `+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function RequestLogsGuardrailsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = fixtureState(state);
  const loading = active === 'loading';
  const filtered = active === 'filtered-empty';
  let data: readonly OrgEnkryptUsageEntry[] | undefined = undefined;
  if (active === 'happy') {
    data = FIXTURE_ROWS;
  } else if (active === 'empty' || active === 'filtered-empty') {
    data = [];
  }
  const error =
    active === 'error'
      ? { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } }
      : null;

  return (
    <View className="flex-1 bg-background">
      <OrganizationRequestLogsView
        key={active}
        activeTab="guardrails"
        guardrailsEnabled
        onTabChange={noop}
        members={[]}
        requests={{
          windowEndMs: FIXTURE_WINDOW_END_MS,
          canStepOlder: true,
          canStepNewer: false,
          onStepOlder: noop,
          onStepNewer: noop,
          data: [],
          error: null,
          isFetching: false,
          onRetry: noop,
          refreshing: false,
          onRefresh: noop,
        }}
        guardrails={{
          windowEndMs: FIXTURE_WINDOW_END_MS,
          canStepOlder: true,
          canStepNewer: false,
          onStepOlder: noop,
          onStepNewer: noop,
          data,
          error,
          isFetching: loading,
          onRetry: noop,
          refreshing: false,
          onRefresh: noop,
          filters: filtered
            ? { outcome: 'blocked', guardrail: 'input', userId: null }
            : { outcome: null, guardrail: null, userId: null },
          onFiltersChange: noop,
        }}
      />
      {Platform.OS === 'android' ? (
        <View pointerEvents="none" className="absolute inset-x-0 bottom-0 h-8 bg-background" />
      ) : null}
    </View>
  );
}
