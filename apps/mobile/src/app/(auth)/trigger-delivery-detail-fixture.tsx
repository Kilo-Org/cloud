import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  type RequestLogsView,
  TriggerDeliverySheetView,
} from '@/components/cloud-triggers/trigger-delivery-sheet';
import {
  type CloudTriggerDelivery,
  type CloudTriggerRequestLogs,
} from '@/lib/cloud-triggers/trigger-draft';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'error',
  'happy',
  'request-webhook',
  'scheduled',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

const BASE_DELIVERY: CloudTriggerDelivery = {
  id: '00000000-0000-4000-8000-000000000001',
  timestamp: '2026-01-01T00:00:00.000Z',
  method: 'POST',
  path: '/api/webhooks/trigger-fixture',
  queryString: null,
  headers: {
    'content-type': 'application/json',
    'x-kilo-event': 'push',
  },
  body: JSON.stringify({ action: 'opened', ref: 'refs/heads/main' }),
  contentType: 'application/json',
  sourceIp: '203.0.113.10',
  startedAt: '2026-01-01T00:00:00.100Z',
  completedAt: '2026-01-01T00:00:02.000Z',
  processStatus: 'success',
  cloudAgentSessionId: 'cloud-agent-session-fixture',
  errorMessage: null,
  triggerSource: 'webhook',
  kiloSessionId: 'session-fixture',
};

const HAPPY_TRANSCRIPT = structuredClone({
  version: 'v2',
  messages: [
    {
      info: { id: 'fixture-user-message', role: 'user' },
      parts: [{ type: 'text', text: 'Review the latest push.' }],
    },
    {
      info: { id: 'fixture-assistant-message', role: 'assistant' },
      parts: [
        { type: 'text', text: 'The push passed all checks.' },
        {
          type: 'tool',
          tool: 'bash',
          state: { status: 'completed', input: { command: 'pnpm test' } },
        },
      ],
    },
  ],
  incompleteMessageCount: 0,
}) as CloudTriggerRequestLogs['transcript'];

const SERVER_ERROR = Object.assign(new Error('Request logs failed'), {
  name: 'TRPCClientError',
  data: { code: 'INTERNAL_SERVER_ERROR' },
});

function fixtureLogs(
  processStatus: CloudTriggerDelivery['processStatus'],
  overrides: Partial<CloudTriggerRequestLogs> = {}
): CloudTriggerRequestLogs {
  return {
    logs: [],
    transcript: null,
    processStatus,
    logsReady: true,
    ...overrides,
  };
}

type FixtureResult = {
  delivery: CloudTriggerDelivery;
  requestLogs: RequestLogsView;
  initialTab: 'logs' | 'request';
};

function fixtureFor(state: FixtureState): FixtureResult {
  const idleLogs = {
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: noop,
  };
  if (state === 'loading') {
    return {
      delivery: { ...BASE_DELIVERY, processStatus: 'inprogress' },
      requestLogs: {
        ...idleLogs,
        isPending: true,
        data: undefined,
      },
      initialTab: 'logs',
    };
  }
  if (state === 'empty') {
    return {
      delivery: BASE_DELIVERY,
      requestLogs: { ...idleLogs, data: fixtureLogs('success') },
      initialTab: 'logs',
    };
  }
  if (state === 'error') {
    return {
      delivery: BASE_DELIVERY,
      requestLogs: {
        ...idleLogs,
        isError: true,
        error: SERVER_ERROR,
        data: undefined,
      },
      initialTab: 'logs',
    };
  }
  if (state === 'request-webhook') {
    return {
      delivery: BASE_DELIVERY,
      requestLogs: {
        ...idleLogs,
        data: fixtureLogs('success', { transcript: HAPPY_TRANSCRIPT }),
      },
      initialTab: 'request',
    };
  }
  if (state === 'scheduled') {
    return {
      delivery: {
        ...BASE_DELIVERY,
        method: 'SCHEDULED',
        path: '',
        headers: {},
        body: '',
        contentType: null,
        sourceIp: null,
        triggerSource: 'scheduled',
      },
      requestLogs: { ...idleLogs, data: fixtureLogs('success') },
      initialTab: 'request',
    };
  }
  return {
    delivery: BASE_DELIVERY,
    requestLogs: {
      ...idleLogs,
      data: fixtureLogs('success', {
        logs: [
          {
            timestamp: '2026-01-01T00:00:01.000Z',
            eventType: 'error',
            message: 'Tool failed',
            content: 'One check did not pass.',
          },
        ],
        transcript: HAPPY_TRANSCRIPT,
      }),
    },
    initialTab: 'logs',
  };
}

/**
 * Development-only route for the design gate: the trigger delivery detail
 * sheet in every state without a backend. A release build refuses the path.
 */
export default function TriggerDeliveryDetailFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixture = fixtureFor(isFixtureState(state) ? state : 'happy');
  return (
    <TriggerDeliverySheetView
      delivery={fixture.delivery}
      visible
      onClose={noop}
      requestLogs={fixture.requestLogs}
      initialTab={fixture.initialTab}
    />
  );
}
