/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { type ChildSessionCallback } from './child-session-callback';
import { ChildSessionCallbackCard } from './child-session-callback-card';

const FIXTURE_STATES = ['completed', 'failed', 'interrupted'] as const;

export type ChildSessionCallbackFixtureState = (typeof FIXTURE_STATES)[number];

export function isChildSessionCallbackFixtureState(
  value: string | undefined
): value is ChildSessionCallbackFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const CALLBACKS = {
  completed: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000001',
    kiloSessionId: '00000000-0000-4000-8000-000000000002',
    messageId: 'msg-fixture-completed',
    status: 'completed',
    branch: 'feature/callback-fixture',
    result:
      '## Summary\n\nThe subagent finished the requested change.\n\n- Updated the response card\n- Added regression coverage',
  },
  failed: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000003',
    kiloSessionId: '00000000-0000-4000-8000-000000000004',
    messageId: 'msg-fixture-failed',
    status: 'failed',
    branch: 'feature/callback-fixture',
    failure: {
      stage: 'agent_activity',
      code: 'assistant_error',
      message: 'The subagent could not complete the task.',
    },
  },
  interrupted: {
    version: 1,
    cloudAgentSessionId: '00000000-0000-4000-8000-000000000005',
    messageId: 'msg-fixture-interrupted',
    status: 'interrupted',
    failure: {
      stage: 'interruption',
      code: 'system_interrupt',
      message: 'The subagent was interrupted before it finished.',
    },
    result: 'Partial findings from the subagent are still available.',
    resultTruncated: true,
  },
} satisfies Record<ChildSessionCallbackFixtureState, ChildSessionCallback>;

const ignoreOpenChildSession = (): void => undefined;

/**
 * Development-only presentation for the subagent completion callback card.
 * The design gate opens completed, failed, and interrupted states through
 * `kiloapp:///dev/child-session-callback-fixture/<state>` without a backend.
 */
export function ChildSessionCallbackFixture({
  state,
}: Readonly<{ state: ChildSessionCallbackFixtureState }>) {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.childSession.subagent')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ChildSessionCallbackCard
          callback={CALLBACKS[state]}
          onOpenChildSession={state === 'interrupted' ? undefined : ignoreOpenChildSession}
        />
      </DetailScreenScrollView>
    </View>
  );
}
