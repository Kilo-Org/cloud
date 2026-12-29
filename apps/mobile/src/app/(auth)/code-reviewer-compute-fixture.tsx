import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ComputeNoticeCard,
  type ComputeNoticeCardProps,
} from '@/components/code-reviewer/compute-notice';
import { ComputeSection } from '@/components/code-reviewer/compute-section';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Server } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import {
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from '@/lib/code-reviewer-compute';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'error',
  'happy',
  'retired',
  'notice-paid',
  'notice-byoc',
  'notice-fallback',
  'notice-error',
] as const;

type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const HAPPY_CAPABILITIES = {
  enabled: true,
  options: [
    { allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' } },
    {
      allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' },
      unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
    },
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
  ],
};

const noop = () => undefined;

function fixtureNotice(state: FixtureState): ComputeNoticeCardProps | undefined {
  if (state === 'notice-paid') {
    return {
      kind: { kind: 'default' },
      rate: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 },
      isError: false,
      onRetry: noop,
    };
  }
  if (state === 'notice-byoc') {
    return {
      kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
      rate: { enabled: true, placement: 'byoc', hourlyUsd: 0.5 },
      isError: false,
      onRetry: noop,
    };
  }
  if (state === 'notice-fallback') {
    return {
      kind: { kind: 'fallback', reason: KILO_HOSTED_REVIEW_COMPUTE_REASON },
      rate: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 },
      isError: false,
      onRetry: noop,
    };
  }
  if (state === 'notice-error') {
    return {
      kind: { kind: 'default' },
      rate: undefined,
      isError: true,
      onRetry: noop,
    };
  }
  return undefined;
}

function SelectionFixture({
  state,
  onRetry,
}: Readonly<{ state: FixtureState; onRetry: () => void }>) {
  const { t } = useTranslation();
  if (state === 'loading') {
    return (
      <RowGroup leadingTile>
        <RowSkeleton tile subtitle />
        <RowSkeleton tile subtitle />
        <RowSkeleton tile subtitle />
      </RowGroup>
    );
  }
  if (state === 'empty') {
    return (
      <EmptyState
        placement="top"
        align="start"
        icon={Server}
        title={t('codeReviewer.compute.emptyTitle')}
        description={t('codeReviewer.compute.emptyDescription')}
      />
    );
  }
  if (state === 'error') {
    return (
      <Card>
        <Text className="text-sm font-medium">{t('codeReviewer.compute.errorTitle')}</Text>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.errorDescription')}
        </Text>
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          accessibilityLabel={t('common.retry')}
          onPress={onRetry}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      </Card>
    );
  }

  const choices = reviewComputeChoices(HAPPY_CAPABILITIES);
  const savedAllocation = state === 'retired' ? 'vercel-small' : null;
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        HAPPY_CAPABILITIES,
        savedAllocation,
        savedReviewComputeReason(HAPPY_CAPABILITIES, savedAllocation)
      )
    );
  }

  return (
    <ComputeSection
      choices={choices}
      savedAllocation={savedAllocation}
      value={savedAllocation}
      canEdit
      busyAllocation={undefined}
      onSelect={noop}
    />
  );
}

/**
 * Development-only route for the design gate: the Code Reviewer compute
 * selection and overview notice states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  const notice = fixtureNotice(fixtureState);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.compute.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {notice === undefined ? (
          <SelectionFixture state={fixtureState} onRetry={noop} />
        ) : (
          <ComputeNoticeCard {...notice} />
        )}
      </DetailScreenScrollView>
    </View>
  );
}
