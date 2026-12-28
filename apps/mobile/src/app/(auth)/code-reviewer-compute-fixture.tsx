/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';

import { ComputeSelectionView } from '@/components/code-reviewer/compute-selection-screen';
import { type ReviewComputeChoice } from '@/lib/code-reviewer-compute';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'happy'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const HAPPY_CHOICES: readonly ReviewComputeChoice[] = [
  { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
];

const noop = () => undefined;
const noopSelect = () => Promise.resolve();
const ERROR_FAILURE = {
  variant: 'server',
  onRetry: noop,
  isRetrying: false,
} as const;

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(candidate => candidate === value) ?? 'happy';
}

/**
 * Development-only route for the design gate: the organization review Compute
 * picker in its loading, empty, error, and happy states without a backend.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = fixtureState(state);
  return (
    <ComputeSelectionView
      isLoading={active === 'loading'}
      loadFailure={active === 'error' ? ERROR_FAILURE : null}
      choices={active === 'happy' ? HAPPY_CHOICES : []}
      savedAllocation={active === 'happy' ? 'aws-ec2-8g' : null}
      onSelect={noopSelect}
    />
  );
}
