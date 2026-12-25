/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture cards and sample prompt never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Bubble } from '@/components/ui/bubble';
import { Text } from '@/components/ui/text';

import { ChildSessionCallbackCard } from './child-session-callback-card';
import { type ChildSessionCallbackPayload } from './child-session-callback';

type FixtureState = 'completed' | 'failed' | 'interrupted' | 'truncated';

const FIXTURES = {
  completed: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000001',
    kiloSessionId: '00000000-0000-4000-8000-000000000002',
    messageId: '00000000-0000-4000-8000-000000000003',
    status: 'completed',
    branch: 'feat/mobile-parity',
    result:
      '### Summary\n\n- Migrated the callback card to native components.\n- Verified the transcript row rhythm.',
  },
  failed: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000004',
    kiloSessionId: '00000000-0000-4000-8000-000000000005',
    status: 'failed',
    errorMessage: 'The setup command failed with exit code 1.',
    failure: { message: 'Workspace setup failed' },
  },
  interrupted: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000006',
    status: 'interrupted',
    result: 'Stopped after collecting the first batch of results.',
  },
  truncated: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000007',
    kiloSessionId: '00000000-0000-4000-8000-000000000008',
    status: 'completed',
    result:
      'The subagent produced a long report that was shortened to fit the callback budget. ' +
      'This final paragraph demonstrates the truncation indicator below the result.',
    resultTruncated: true,
  },
} satisfies Record<FixtureState, ChildSessionCallbackPayload>;

const ALL_FIXTURES: readonly ChildSessionCallbackPayload[] = [
  FIXTURES.completed,
  FIXTURES.failed,
  FIXTURES.interrupted,
  FIXTURES.truncated,
];

function callbacksForState(state: string | undefined): readonly ChildSessionCallbackPayload[] {
  if (state === 'completed') {
    return [FIXTURES.completed];
  }
  if (state === 'failed') {
    return [FIXTURES.failed];
  }
  if (state === 'interrupted') {
    return [FIXTURES.interrupted];
  }
  if (state === 'truncated') {
    return [FIXTURES.truncated];
  }
  return ALL_FIXTURES;
}

export function ChildSessionCallbackFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const callbacks = callbacksForState(state);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.childSession.subagent')} />
      <DetailScreenScrollView className="flex-1">
        {callbacks.map(payload => (
          <View key={payload.cloudAgentSessionId} className="px-4 py-1">
            <ChildSessionCallbackCard callback={payload} onOpenChildSession={() => undefined} />
          </View>
        ))}
        <View className="px-4 py-1">
          <Bubble side="user">
            <Text>Run the migration and summarize any failures.</Text>
          </Bubble>
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
