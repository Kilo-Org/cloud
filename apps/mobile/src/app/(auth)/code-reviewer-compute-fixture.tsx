import { Redirect, useLocalSearchParams } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ComputeEditor, ComputeEditorSkeleton } from '@/components/code-reviewer/compute-editor';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  type ReviewComputeCapabilities,
  reviewComputeChoicesForSaved,
} from '@/lib/code-reviewer-compute';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'happy',
  'unavailable-saved',
  'error',
  'read-only',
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
const CONTAINERS_STANDARD_3 = {
  provider: { id: 'cloudflare-containers', account: 'kilo' },
  instanceType: 'standard-3',
} as const;

const happyCapabilities: ReviewComputeCapabilities = {
  enabled: true,
  options: [{ allocation: AWS_EC2_8G }, { allocation: AWS_EC2_4G }],
};

const unavailableSavedCapabilities: ReviewComputeCapabilities = {
  enabled: true,
  options: [{ allocation: CONTAINERS_STANDARD_3 }, { allocation: AWS_EC2_4G }],
};

/**
 * Development-only route for the design gate: the organization Code Reviewer
 * compute picker in its loading, empty, happy, unavailable-saved, error, and
 * read-only states. The development fixture path in `src/app/+native-intent.tsx`
 * maps to it, and a release build refuses the path outright.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';

  let body: ReactNode = null;
  if (fixtureState === 'loading') {
    body = <ComputeEditorSkeleton />;
  } else if (fixtureState === 'empty') {
    body = <ComputeEditor choices={[]} savedAllocation={null} selected={null} onSelect={noop} />;
  } else if (fixtureState === 'unavailable-saved') {
    body = (
      <ComputeEditor
        choices={reviewComputeChoicesForSaved(
          unavailableSavedCapabilities,
          'cloudflare-containers-standard-3'
        )}
        savedAllocation="cloudflare-containers-standard-3"
        selected="cloudflare-containers-standard-3"
        onSelect={noop}
      />
    );
  } else if (fixtureState === 'happy' || fixtureState === 'read-only') {
    body = (
      <ComputeEditor
        choices={reviewComputeChoicesForSaved(happyCapabilities, 'aws-ec2-8g')}
        savedAllocation="aws-ec2-8g"
        selected="aws-ec2-8g"
        disabled={fixtureState === 'read-only'}
        onSelect={noop}
      />
    );
  } else {
    body = <QueryError variant="server" onRetry={noop} />;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.compute.title')} />
      {fixtureState === 'error' ? (
        body
      ) : (
        <DetailScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          {body}
        </DetailScreenScrollView>
      )}
    </View>
  );
}
