/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import {
  type ComputeAllocationChoice,
  ComputeAllocationScreen,
} from '@/components/code-reviewer/compute-allocation-screen';

const STATES = ['loading', 'empty', 'error', 'error-no-retry', 'happy'] as const;
type FixtureState = (typeof STATES)[number];

function fixtureChoices(t: TFunction): readonly ComputeAllocationChoice[] {
  return [
    { value: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
    {
      value: 'aws-ec2-8g',
      label: 'AWS EC2 · 2 vCPU · 8 GiB',
      unavailableReason: t('codeReviewer.compute.notOffered'),
    },
  ];
}

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function ComputeAllocationFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const happy = active === 'happy';
  let error: { variant: 'server'; onRetry?: () => void } | null = null;
  if (active === 'error') {
    error = { variant: 'server', onRetry: () => undefined };
  } else if (active === 'error-no-retry') {
    error = { variant: 'server' };
  }
  return (
    <ComputeAllocationScreen
      title={t('codeReviewer.compute.title')}
      choices={happy ? fixtureChoices(t) : []}
      selected={happy ? 'aws-ec2-4g' : null}
      loading={active === 'loading'}
      error={error}
      onSelect={() => Promise.resolve()}
    />
  );
}

export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ComputeAllocationFixture key={state ?? 'happy'} state={state} />;
}
