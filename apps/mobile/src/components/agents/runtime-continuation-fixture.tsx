import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { RUNTIME_CONTINUATION_PROMPTS } from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';

const FIXTURE_STATES = ['interrupted', 'restarted', 'output-limit'] as const;

export type RuntimeContinuationFixtureState = (typeof FIXTURE_STATES)[number];

export function isRuntimeContinuationFixtureState(
  value: string | undefined
): value is RuntimeContinuationFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only presentation for the automatic continuation status card.
 * The design gate opens interrupted, restarted, and output-limit states through
 * `kiloapp:///dev/runtime-continuation-fixture/<state>` without a backend.
 */
export function RuntimeContinuationFixture({
  state,
}: Readonly<{ state: RuntimeContinuationFixtureState }>) {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.session.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RuntimeContinuationCard
          continuation={{ reason: state, text: RUNTIME_CONTINUATION_PROMPTS[state] }}
        />
      </DetailScreenScrollView>
    </View>
  );
}
