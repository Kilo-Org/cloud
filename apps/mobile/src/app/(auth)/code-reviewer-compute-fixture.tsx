import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ReviewerComputeSectionView } from '@/components/code-reviewer/reviewer-compute-section';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { type ReviewComputeChoice, type ReviewComputeState } from '@/lib/code-reviewer-compute';
import { type ReviewComputeAllocation } from '@/lib/code-reviewer-config';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'default',
  'happy',
  'unavailable',
  'error',
  'read-only',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;
const SAVED: ReviewComputeAllocation = 'aws-ec2-8g';
const CHOICES: readonly ReviewComputeChoice[] = [
  { allocation: SAVED, label: 'AWS EC2 · 2 vCPU · 8 GiB' },
  { allocation: 'aws-ec2-16g', label: 'AWS EC2 · 4 vCPU · 16 GiB' },
];

type FixtureView = Readonly<{
  state: ReviewComputeState;
  canEdit: boolean;
}>;

function fixtureView(state: FixtureState): FixtureView {
  switch (state) {
    case 'loading': {
      return { state: { status: 'loading', savedAllocation: SAVED }, canEdit: true };
    }
    case 'empty': {
      return { state: { status: 'hidden' }, canEdit: true };
    }
    case 'default': {
      return {
        state: { status: 'ready', choices: CHOICES, savedAllocation: null, savedReason: null },
        canEdit: true,
      };
    }
    case 'unavailable': {
      return {
        state: {
          status: 'ready',
          choices: [
            {
              allocation: SAVED,
              label: 'AWS EC2 · 2 vCPU · 8 GiB',
              unavailableReason: 'The BYOC account is disconnected.',
            },
            CHOICES.at(1) as ReviewComputeChoice,
          ],
          savedAllocation: SAVED,
          savedReason: 'The BYOC account is disconnected.',
        },
        canEdit: true,
      };
    }
    case 'error': {
      return {
        state: {
          status: 'error',
          savedAllocation: SAVED,
          savedChoice: {
            allocation: SAVED,
            label: 'AWS EC2 · 2 vCPU · 8 GiB',
            unavailableReason: 'Compute offers could not load',
          },
        },
        canEdit: true,
      };
    }
    case 'read-only': {
      return {
        state: { status: 'ready', choices: CHOICES, savedAllocation: SAVED, savedReason: null },
        canEdit: false,
      };
    }
    case 'happy': {
      return {
        state: { status: 'ready', choices: CHOICES, savedAllocation: SAVED, savedReason: null },
        canEdit: true,
      };
    }
    default: {
      return { state: { status: 'hidden' }, canEdit: false };
    }
  }
}

/**
 * Development-only route for the design gate: the Code Reviewer compute
 * selection in its loading, empty, default, happy, unavailable, error, and
 * read-only states. The development fixture path in `src/app/+native-intent.tsx`
 * maps to it, and a release build refuses the path outright.
 */
export default function CodeReviewerComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'default';
  const view = fixtureView(fixtureState);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.compute.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {view.state.status === 'hidden' ? (
          <Card>
            <Text className="text-sm font-medium">{t('codeReviewer.compute.emptyTitle')}</Text>
            <Text variant="muted" className="text-xs">
              {t('codeReviewer.compute.emptyDescription')}
            </Text>
          </Card>
        ) : (
          <ReviewerComputeSectionView
            state={view.state}
            canEdit={view.canEdit}
            onSelect={noop}
            onRetry={noop}
          />
        )}
      </DetailScreenScrollView>
    </View>
  );
}
