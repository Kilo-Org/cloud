import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ComputeAllocationSectionView } from '@/components/code-reviewer/compute-allocation-section';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { Server } from '@/components/ui/icons';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { type ReviewComputeCapabilities } from '@/lib/code-reviewer-compute';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'error',
  'happy',
  'saved-unavailable',
  'read-only',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

const OFFERED_CAPABILITIES: ReviewComputeCapabilities = {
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
    },
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
  ],
};

const NO_OFFERS_CAPABILITIES: ReviewComputeCapabilities = {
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

type FixtureProps = Readonly<{
  capabilities: ReviewComputeCapabilities | undefined;
  offersState: 'loading' | 'error' | 'ready';
  savedAllocation: SandboxAllocation | null;
  canEdit: boolean;
}>;

const FIXTURE_PROPS = {
  loading: {
    capabilities: undefined,
    offersState: 'loading',
    savedAllocation: null,
    canEdit: true,
  },
  empty: {
    capabilities: NO_OFFERS_CAPABILITIES,
    offersState: 'ready',
    savedAllocation: null,
    canEdit: true,
  },
  error: {
    capabilities: undefined,
    offersState: 'error',
    savedAllocation: 'aws-ec2-8g',
    canEdit: true,
  },
  'saved-unavailable': {
    capabilities: OFFERED_CAPABILITIES,
    offersState: 'ready',
    savedAllocation: 'aws-ec2-16g',
    canEdit: true,
  },
  'read-only': {
    capabilities: OFFERED_CAPABILITIES,
    offersState: 'ready',
    savedAllocation: 'aws-ec2-8g',
    canEdit: false,
  },
  happy: {
    capabilities: OFFERED_CAPABILITIES,
    offersState: 'ready',
    savedAllocation: 'aws-ec2-4g',
    canEdit: true,
  },
} satisfies Record<FixtureState, FixtureProps>;

/**
 * Development-only route for the design gate: the organization Code Reviewer
 * Compute allocation section in its loading, empty, error, happy,
 * saved-unavailable, and read-only states. A release build refuses the path.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  const props = FIXTURE_PROPS[fixtureState];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.codeReviewer')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {fixtureState === 'empty' ? (
          <Section label={t('cloudAgent.compute.title')}>
            <EmptyState
              placement="top"
              align="start"
              icon={Server}
              title={t('codeReviewer.compute.emptyTitle')}
              description={t('codeReviewer.compute.emptyDescription')}
            />
          </Section>
        ) : (
          <>
            <ComputeAllocationSectionView
              capabilities={props.capabilities}
              offersState={props.offersState}
              savedAllocation={props.savedAllocation}
              canEdit={props.canEdit}
              isSaving={false}
              onSelect={noop}
              onRetryOffers={noop}
            />
            {props.canEdit ? null : (
              <Text className="text-xs text-muted-foreground">
                {t('securityAgent.sla.permissionNote')}
              </Text>
            )}
          </>
        )}
      </DetailScreenScrollView>
    </View>
  );
}
