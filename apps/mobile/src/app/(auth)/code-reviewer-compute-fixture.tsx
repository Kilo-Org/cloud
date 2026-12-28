import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { ComputePickerSheet } from '@/components/code-reviewer/compute-picker-sheet';
import { type ReviewComputeCapabilities } from '@/lib/code-reviewer-compute';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'happy', 'unavailable'] as const;

type CodeReviewerComputeFixtureState = (typeof FIXTURE_STATES)[number];

function isCodeReviewerComputeFixtureState(
  value: string | undefined
): value is CodeReviewerComputeFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const HAPPY_CAPABILITIES: ReviewComputeCapabilities = {
  enabled: true,
  options: [
    {
      allocation: {
        provider: { id: 'aws-ec2', account: 'byoc' },
        instanceType: 'c7i.large',
      },
    },
    {
      allocation: {
        provider: { id: 'aws-ec2', account: 'byoc' },
        instanceType: 'm7i.large',
      },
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

const EMPTY_CAPABILITIES: ReviewComputeCapabilities = {
  enabled: true,
  options: [
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
  ],
};

function fixtureCapabilities(
  state: CodeReviewerComputeFixtureState
): ReviewComputeCapabilities | undefined {
  if (state === 'happy' || state === 'unavailable') {
    return HAPPY_CAPABILITIES;
  }
  if (state === 'empty') {
    return EMPTY_CAPABILITIES;
  }
  return undefined;
}

function FixtureSheet({ state }: Readonly<{ state: CodeReviewerComputeFixtureState }>) {
  const [value, setValue] = useState<SandboxAllocation | null>(
    state === 'unavailable' ? 'aws-ec2-8g' : null
  );
  const capabilities = fixtureCapabilities(state);
  const savedAllocation = state === 'unavailable' ? 'aws-ec2-8g' : null;

  return (
    <View className="flex-1 bg-background">
      <ComputePickerSheet
        visible
        savedAllocation={savedAllocation}
        value={value}
        capabilities={capabilities}
        isLoading={state === 'loading'}
        isError={state === 'error'}
        canEdit
        onSelect={setValue}
        onRetry={() => undefined}
        onClose={() => undefined}
      />
    </View>
  );
}

/**
 * Development-only route for the design gate: the organization Code Reviewer
 * compute picker in its loading, empty, error, happy, and unavailable-saved
 * states. The development fixture path in `src/app/+native-intent.tsx` maps to
 * it, and a release build refuses the path outright.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = isCodeReviewerComputeFixtureState(state) ? state : 'happy';
  return <FixtureSheet key={fixtureState} state={fixtureState} />;
}
