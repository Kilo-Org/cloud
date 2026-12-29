/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { RUNTIME_CONTINUATION_PROMPTS, type RuntimeContinuation } from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';

const FIXTURE_STATES = ['interrupted', 'restarted', 'output-limit'] as const;

export type RuntimeContinuationFixtureState = (typeof FIXTURE_STATES)[number];

export function isRuntimeContinuationFixtureState(
  value: string | undefined
): value is RuntimeContinuationFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const CONTINUATIONS = {
  interrupted: {
    reason: 'interrupted',
    text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
  },
  restarted: {
    reason: 'restarted',
    text: RUNTIME_CONTINUATION_PROMPTS.restarted,
  },
  'output-limit': {
    reason: 'output-limit',
    text: RUNTIME_CONTINUATION_PROMPTS['output-limit'],
  },
} satisfies Record<RuntimeContinuationFixtureState, RuntimeContinuation>;

/**
 * Development-only presentation for the automatic runtime continuation status
 * card. The design gate opens interrupted, restarted, and output-limit states
 * through `kiloapp:///dev/runtime-continuation-fixture/<state>` without a
 * backend.
 */
export function RuntimeContinuationFixture({
  state,
}: Readonly<{ state: RuntimeContinuationFixtureState }>) {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.runtimeContinuation.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RuntimeContinuationCard continuation={CONTINUATIONS[state]} />
      </DetailScreenScrollView>
    </View>
  );
}
