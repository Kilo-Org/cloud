import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { ComputeScreenView } from '@/components/code-reviewer/compute-screen';
import {
  type ReviewComputeCapabilities,
  reviewComputeChoicesForSaved,
} from '@/lib/code-reviewer-compute';

function happyCapabilities(repositoryUnavailableReason: string): ReviewComputeCapabilities {
  return {
    enabled: true,
    options: [
      { allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' } },
      {
        allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
        repositoryUnavailableReason,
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

const HAPPY_SAVED = 'aws-ec2-4g';
const UNAVAILABLE_SAVED = 'cloudflare-containers-standard-3';

export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <CodeReviewerComputeFixture state={state} />;
}

function CodeReviewerComputeFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const subtitle = t('common.organization');

  if (state === 'loading') {
    return <ComputeScreenView subtitle={subtitle} phase={{ kind: 'loading' }} />;
  }
  if (state === 'error') {
    return (
      <ComputeScreenView
        subtitle={subtitle}
        phase={{ kind: 'error', variant: 'server', onRetry: () => undefined, isRetrying: false }}
      />
    );
  }
  if (state === 'empty') {
    return <ComputeScreenView subtitle={subtitle} phase={{ kind: 'empty' }} />;
  }

  const unavailableSaved = state === 'unavailable-saved';
  const savedAllocation = unavailableSaved ? UNAVAILABLE_SAVED : HAPPY_SAVED;
  const capabilities = happyCapabilities(t('codeReviewer.compute.reason.notEnabled'));
  const choices = reviewComputeChoicesForSaved(capabilities, savedAllocation);
  return (
    <ComputeScreenView
      subtitle={subtitle}
      phase={{
        kind: 'ready',
        choices,
        selectedAllocation: savedAllocation,
        pending: null,
        failure: null,
        onSelect: () => undefined,
      }}
    />
  );
}
