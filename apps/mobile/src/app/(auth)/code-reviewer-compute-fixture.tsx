import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { ReviewComputeView } from '@/components/code-reviewer/review-compute-screen';
import { reviewComputeChoicesWithSaved } from '@/lib/code-reviewer-compute';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'happy', 'saved-unavailable'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

type SampleCapabilities = NonNullable<Parameters<typeof reviewComputeChoicesWithSaved>[0]>;

function sampleCapabilities(awsUnavailableReason: string): SampleCapabilities {
  return {
    enabled: true,
    options: [
      {
        allocation: {
          provider: { id: 'aws-ec2', account: 'byoc' },
          instanceType: 'm7i.large',
        },
      },
      {
        allocation: {
          provider: { id: 'aws-ec2', account: 'byoc' },
          instanceType: 'c7i.large',
        },
        unavailableReason: awsUnavailableReason,
      },
      {
        allocation: {
          provider: { id: 'cloudflare-containers', account: 'kilo' },
          instanceType: 'standard-3',
        },
      },
    ],
  };
}

const SAVED_ALLOCATION = 'cloudflare-containers-standard-3' as const;

type ComputeViewProps = Parameters<typeof ReviewComputeView>[0];

/**
 * Development-only route for the design gate: the Code Reviewer compute
 * selection screen in its loading, empty, error, happy, and saved-unavailable
 * states. The development fixture path in `src/app/+native-intent.tsx` maps to
 * it, and a release build refuses the path outright.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  const contentState: ComputeViewProps['state'] = (() => {
    if (fixtureState === 'loading') {
      return { kind: 'loading' };
    }
    if (fixtureState === 'empty') {
      return { kind: 'empty' };
    }
    if (fixtureState === 'error') {
      return {
        kind: 'error',
        variant: 'server',
        onRetry: noop,
        isRetrying: false,
      };
    }
    const savedAllocation = fixtureState === 'saved-unavailable' ? SAVED_ALLOCATION : null;
    const choices = reviewComputeChoicesWithSaved(
      sampleCapabilities(t('codeReviewer.compute.reasons.unsupportedProvider')),
      savedAllocation
    );
    const savedChoice =
      savedAllocation === null
        ? undefined
        : choices.find(choice => choice.allocation === savedAllocation);
    return {
      kind: 'ready',
      choices,
      selected: savedAllocation,
      notice:
        savedChoice?.unavailableReason === undefined
          ? null
          : t('codeReviewer.compute.savedUnavailable', { reason: savedChoice.unavailableReason }),
      disabled: false,
      pending: undefined,
      failure: null,
      retryInFlight: false,
      onSelect: noop,
      onRetry: noop,
    };
  })();

  return <ReviewComputeView title={t('cloudAgent.compute.title')} state={contentState} />;
}
