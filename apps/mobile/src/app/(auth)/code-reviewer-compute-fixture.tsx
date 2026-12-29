/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ReviewComputeRow,
  ReviewComputeSheet,
} from '@/components/code-reviewer/review-compute-section';
import {
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from '@/components/code-reviewer/review-compute-offers';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Text } from '@/components/ui/text';
import { type ReviewSandboxAllocation } from '@/lib/code-reviewer-config';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['default', 'selected', 'unavailable', 'read-only', 'sheet'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const AWS_OPTION = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
};

const noop = () => undefined;

function CodeReviewerComputeFixture({ state }: Readonly<{ state: FixtureState }>) {
  const { t } = useTranslation();
  const capabilities =
    state === 'unavailable'
      ? {
          enabled: true,
          options: [
            {
              allocation: AWS_OPTION.allocation,
              unavailableReason: t('codeReviewer.compute.unsupportedProviderReason'),
            },
          ],
        }
      : { enabled: true, options: [AWS_OPTION] };
  const savedAllocation: ReviewSandboxAllocation | null = state === 'default' ? null : 'aws-ec2-4g';
  const choices = reviewComputeChoices(capabilities);
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        capabilities,
        savedAllocation,
        savedReviewComputeReason(capabilities, savedAllocation)
      )
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.compute.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ReviewComputeRow
          choices={choices}
          savedAllocation={savedAllocation}
          value={savedAllocation}
          onChoose={noop}
          disabled={state === 'read-only'}
        />
        {state === 'read-only' ? (
          <Text className="text-xs text-muted-foreground">
            {t('securityAgent.sla.permissionNote')}
          </Text>
        ) : null}
      </DetailScreenScrollView>
      {state === 'sheet' ? (
        <ReviewComputeSheet
          visible
          onClose={noop}
          choices={choices}
          value={savedAllocation}
          onChange={noop}
        />
      ) : null}
    </View>
  );
}

/**
 * Development-only route for the design gate: the organization Code Reviewer
 * compute picker in its default, selected, unavailable, read-only, and open
 * sheet states. A release build refuses the path outright.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'default';
  return <CodeReviewerComputeFixture key={fixtureState} state={fixtureState} />;
}
