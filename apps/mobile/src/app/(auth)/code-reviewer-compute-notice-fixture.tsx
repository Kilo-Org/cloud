/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CodeReviewComputeNoticeCard } from '@/components/code-reviewer/code-review-compute-notice';
import { type CodeReviewComputeNoticeState } from '@/components/code-reviewer/code-review-compute-notice-helpers';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'paid',
  'paid-no-price',
  'policy-exempt',
  'policy-shadow',
  'byoc',
  'fallback',
  'error',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

const FIXTURE_NOTICES = {
  paid: { kind: 'paid', hourlyUsd: 0.5 },
  'paid-no-price': { kind: 'paid', hourlyUsd: null },
  'policy-exempt': { kind: 'policy', policy: 'included' },
  'policy-shadow': { kind: 'policy', policy: 'rollout' },
  byoc: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
  fallback: {
    kind: 'fallback',
    reason: { kind: 'selection-disabled' },
    rate: { hourlyUsd: 0.5 },
  },
  error: { kind: 'error' },
} satisfies Record<FixtureState, CodeReviewComputeNoticeState>;

/**
 * Development-only route for the design gate: the Code Reviewer compute notice
 * in its paid, policy, BYOC, fallback and pricing-unavailable states. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright.
 */
export default function CodeReviewerComputeNoticeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = isFixtureState(state) ? state : 'paid';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <CodeReviewComputeNoticeCard state={FIXTURE_NOTICES[active]} onRetry={noop} />
      </DetailScreenScrollView>
    </View>
  );
}
