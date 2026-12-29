import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { ComputeScreenView } from '@/components/code-reviewer/compute-screen';
import {
  buildReviewComputeChoices,
  type ReviewComputeCapabilities,
  reviewComputeSavedNotice,
} from '@/lib/code-reviewer-compute';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'error',
  'happy',
  'unavailable',
  'saved-unoffered',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

const AWS_EC2_4G = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'c7i.large',
} as const;
const AWS_EC2_8G = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'm7i.large',
} as const;

const HAPPY_CAPABILITIES: ReviewComputeCapabilities = {
  enabled: true,
  options: [{ allocation: AWS_EC2_4G }, { allocation: AWS_EC2_8G }],
};

const SAVED_UNOFFERED_CAPABILITIES: ReviewComputeCapabilities = {
  enabled: true,
  options: [{ allocation: AWS_EC2_4G }],
};

/**
 * Development-only route for the design gate: the organization Code Reviewer
 * compute selector in its loading, empty, error, happy, unavailable, and
 * saved-unoffered states. A release build refuses the path outright.
 */
function fixtureBody(
  fixtureState: FixtureState,
  unavailableReason: string
): Parameters<typeof ComputeScreenView>[0]['body'] {
  if (fixtureState === 'loading') {
    return { kind: 'loading' };
  }
  if (fixtureState === 'empty') {
    return { kind: 'empty' };
  }
  if (fixtureState === 'error') {
    return { kind: 'error', variant: 'server', onRetry: noop, isRetrying: false };
  }
  const savedAllocation: SandboxAllocation | null =
    fixtureState === 'saved-unoffered' ? 'aws-ec2-8g' : null;
  let capabilities: ReviewComputeCapabilities = HAPPY_CAPABILITIES;
  if (fixtureState === 'unavailable') {
    capabilities = {
      enabled: true,
      options: [{ allocation: AWS_EC2_4G }, { allocation: AWS_EC2_8G, unavailableReason }],
    };
  } else if (fixtureState === 'saved-unoffered') {
    capabilities = SAVED_UNOFFERED_CAPABILITIES;
  }
  const choices = buildReviewComputeChoices(capabilities, savedAllocation);
  return {
    kind: 'ready',
    choices,
    selected: savedAllocation,
    pending: null,
    onSelect: noop,
    notice: reviewComputeSavedNotice(choices, savedAllocation),
    failure: null,
  };
}

export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  return (
    <ComputeScreenView
      subtitle={t('common.organization')}
      body={fixtureBody(fixtureState, t('codeReviewer.compute.noLongerOffered'))}
    />
  );
}
