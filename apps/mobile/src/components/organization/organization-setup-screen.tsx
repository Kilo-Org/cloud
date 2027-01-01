/* eslint-disable max-lines -- the setup checklist keeps its four states, progress bar and three step actions in one screen contract. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type Href, useNavigation, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Code, GitBranch, ListTodo, Users } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useMotionPolicy } from '@/lib/a11y/motion';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { useToggleReviewer } from '@/lib/hooks/use-code-reviewer';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgOnboardingChecklist,
} from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { ORGANIZATION_HUB_PATH, ORGANIZATION_HUB_ROUTE_NAME } from '@/lib/organization-navigation';

import { staleOrganizationScopeExit } from './organization-scope-model';

/** The navigation object a screen of a Stack sees. */
type StackNavigation = {
  getState: () => { index: number; routes: { name: string }[] };
};

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type OrganizationOnboardingChecklist = RouterOutputs['organizations']['getOnboardingChecklist'];

type OrganizationSetupViewState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'error'; isRetrying: boolean; onRetry: () => void }>
  | Readonly<{ kind: 'permission-denied' }>
  | Readonly<{
      kind: 'checklist';
      checklist: OrganizationOnboardingChecklist;
      codeReviewerBusy: boolean;
      onConnectSourceControl: () => void;
      onEnableCodeReviewer: () => void;
      onInviteTeam: () => void;
      onBackToHub: () => void;
    }>;

type OrganizationSetupViewProps = Readonly<{
  state: OrganizationSetupViewState;
}>;

const SETUP_TITLE_KEY = 'organization.setup.title';

function SetupProgressBar({ completed, total }: Readonly<{ completed: number; total: number }>) {
  const { t } = useTranslation();
  const { reducedMotion } = useMotionPolicy();
  const ratio = total > 0 ? Math.min(1, Math.max(0, completed / total)) : 0;
  const progress = useSharedValue(ratio);
  const fillStyle = useAnimatedStyle(() => ({ width: `${progress.value * 100}%` }));

  useEffect(() => {
    progress.value = reducedMotion ? ratio : withTiming(ratio, { duration: 200 });
  }, [progress, ratio, reducedMotion]);

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={t('organization.setup.progressA11y', { completed, total })}
      accessibilityValue={{ min: 0, max: total, now: completed }}
      className="h-2 overflow-hidden rounded-full bg-muted-soft"
    >
      <Animated.View className="h-full rounded-full bg-primary" style={fillStyle} />
    </View>
  );
}

function SetupProgressCard({
  checklist,
}: Readonly<{ checklist: OrganizationOnboardingChecklist }>) {
  const { t } = useTranslation();
  return (
    <Card>
      <View className="gap-1">
        <Eyebrow>{t('organization.setup.progressEyebrow')}</Eyebrow>
        <Text variant="muted">{t('organization.setup.progressDescription')}</Text>
      </View>
      <View className="flex-row items-baseline justify-between gap-3">
        <Text variant="heading" className="tabular-nums">
          {`${checklist.completedCount}/${checklist.totalCount}`}
        </Text>
        <Text variant="caption">{t('organization.setup.stepsComplete')}</Text>
      </View>
      <SetupProgressBar completed={checklist.completedCount} total={checklist.totalCount} />
    </Card>
  );
}

function SetupSkeleton() {
  const { t } = useTranslation();
  return (
    <>
      <Card>
        <View className="gap-1">
          <Skeleton className="h-3 w-28 rounded bg-muted-soft" />
          <Skeleton className="h-4 w-56 rounded bg-muted-soft" />
        </View>
        <Skeleton className="h-2 w-full rounded-full bg-muted-soft" />
      </Card>
      <Section label={t('organization.setup.stepsLabel')}>
        <RowGroup leadingTile>
          <RowSkeleton tile subtitle />
          <RowSkeleton tile subtitle />
          <RowSkeleton tile subtitle />
        </RowGroup>
      </Section>
    </>
  );
}

function SetupSteps({
  checklist,
  codeReviewerBusy,
  onConnectSourceControl,
  onEnableCodeReviewer,
  onInviteTeam,
}: Readonly<{
  checklist: OrganizationOnboardingChecklist;
  codeReviewerBusy: boolean;
  onConnectSourceControl: () => void;
  onEnableCodeReviewer: () => void;
  onInviteTeam: () => void;
}>) {
  const { t } = useTranslation();
  const stepDone = (key: OrganizationOnboardingChecklist['steps'][number]['key']) =>
    checklist.steps.find(step => step.key === key)?.done ?? false;

  const sourceControlDone = stepDone('source-control');
  const codeReviewerDone = stepDone('code-reviewer');
  const inviteTeamDone = stepDone('invite-team');
  const canEnableCodeReviewer = checklist.connectedPlatform != null;

  let codeReviewerSubtitle = t('organization.setup.codeReviewerDescription');
  if (codeReviewerDone) {
    codeReviewerSubtitle = t('common.enabled');
  } else if (!canEnableCodeReviewer) {
    codeReviewerSubtitle = t('organization.setup.codeReviewerNeedsSourceControl');
  }

  return (
    <Section label={t('organization.setup.stepsLabel')}>
      <RowGroup leadingTile>
        <RowFrame
          icon={GitBranch}
          title={t('organization.setup.sourceControlTitle')}
          subtitle={{
            text: sourceControlDone
              ? t('common.connected')
              : t('organization.setup.sourceControlDescription'),
            numberOfLines: 2,
          }}
          trailing={
            sourceControlDone
              ? { kind: 'check', selected: true }
              : {
                  kind: 'action',
                  label: t('common.connectGithub'),
                  onPress: onConnectSourceControl,
                  testID: 'organization-setup-connect-source-control',
                }
          }
        />
        <RowFrame
          icon={Code}
          title={t('common.codeReviewer')}
          subtitle={{ text: codeReviewerSubtitle, numberOfLines: 2 }}
          trailing={
            codeReviewerDone
              ? { kind: 'check', selected: true }
              : {
                  kind: 'action',
                  label: t('organization.setup.turnOn'),
                  accessibilityLabel: t('organization.setup.turnOnCodeReviewer'),
                  onPress: onEnableCodeReviewer,
                  disabled: !canEnableCodeReviewer || codeReviewerBusy,
                  accessibilityState: {
                    busy: codeReviewerBusy,
                    disabled: !canEnableCodeReviewer || codeReviewerBusy,
                  },
                  testID: 'organization-setup-enable-code-reviewer',
                }
          }
        />
        <RowFrame
          icon={Users}
          title={t('organization.setup.inviteTeamTitle')}
          subtitle={{
            text: inviteTeamDone
              ? t('common.completed')
              : t('organization.setup.inviteTeamDescription'),
            numberOfLines: 2,
          }}
          trailing={{ kind: 'chevron' }}
          onPress={onInviteTeam}
          testID="organization-setup-invite-team"
        />
      </RowGroup>
    </Section>
  );
}

function SetupCompleteSummary({ onBackToHub }: Readonly<{ onBackToHub: () => void }>) {
  const { t } = useTranslation();
  const label = t('organization.setup.backToOrganization');
  return (
    <Card>
      <View className="gap-1">
        <Text variant="heading">{t('organization.setup.completeTitle')}</Text>
        <Text variant="muted">{t('organization.setup.completeDescription')}</Text>
      </View>
      <Button accessibilityLabel={label} onPress={onBackToHub}>
        <Text>{label}</Text>
      </Button>
    </Card>
  );
}

/**
 * The organization setup checklist's presentation for every state. Exported so
 * the development fixture renders the production states without a backend.
 */
export function OrganizationSetupView({ state }: OrganizationSetupViewProps) {
  const { t } = useTranslation();
  const title = t(SETUP_TITLE_KEY);

  if (state.kind === 'permission-denied') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <PermissionDenied description={t('organization.setup.permissionDenied')} showBack={false} />
      </View>
    );
  }

  if (state.kind === 'empty') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <EmptyState
          icon={ListTodo}
          title={t('organization.setup.emptyTitle')}
          description={t('organization.setup.emptyDescription')}
        />
      </View>
    );
  }

  if (state.kind === 'error') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <QueryError
          title={t('organization.setup.loadErrorTitle')}
          message={t('organization.boundary.loadErrorMessage')}
          onRetry={() => {
            state.onRetry();
          }}
          isRetrying={state.isRetrying}
        />
      </View>
    );
  }

  if (state.kind === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <SetupSkeleton />
        </TabScreenScrollView>
      </View>
    );
  }

  const allDone =
    state.checklist.steps.length > 0 && state.checklist.steps.every(step => step.done);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SetupProgressCard checklist={state.checklist} />
        {allDone ? (
          <SetupCompleteSummary
            onBackToHub={() => {
              state.onBackToHub();
            }}
          />
        ) : (
          <SetupSteps
            checklist={state.checklist}
            codeReviewerBusy={state.codeReviewerBusy}
            onConnectSourceControl={() => {
              state.onConnectSourceControl();
            }}
            onEnableCodeReviewer={() => {
              state.onEnableCodeReviewer();
            }}
            onInviteTeam={() => {
              state.onInviteTeam();
            }}
          />
        )}
      </TabScreenScrollView>
    </View>
  );
}

/**
 * Native organization setup checklist reachable from the organization hub for
 * billing roles. Mirrors the web wizard's source-control, Code Reviewer and
 * invite-team steps without any billing top-up or checkout link.
 */
export function OrganizationSetupScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(SETUP_TITLE_KEY)} backFallback={ORGANIZATION_HUB_PATH} />;
  }

  if (!isMoneyRole(role)) {
    return <OrganizationSetupView state={{ kind: 'permission-denied' }} />;
  }

  return <OrganizationSetupChecklist organizationId={organizationId} />;
}

function OrganizationSetupChecklist({ organizationId }: Readonly<{ organizationId: string }>) {
  const router = useRouter();
  const stackSafeRouter = useStackSafeReplace();
  const navigation = useNavigation<StackNavigation>();
  const { t } = useTranslation();
  const checklist = useOrgOnboardingChecklist(organizationId);
  const codeReviewerToggle = useToggleReviewer(organizationId, 'github');

  useRouteForegroundRefresh([[['organizations', 'getOnboardingChecklist']]]);

  if (checklist.isPending) {
    return <OrganizationSetupView state={{ kind: 'loading' }} />;
  }

  if (checklist.isError) {
    return (
      <OrganizationSetupView
        state={{
          kind: 'error',
          isRetrying: checklist.isFetching,
          onRetry: () => {
            void checklist.refetch();
          },
        }}
      />
    );
  }

  if (checklist.data.steps.length === 0) {
    return <OrganizationSetupView state={{ kind: 'empty' }} />;
  }

  const connectSourceControl = () => {
    void openAppShellHandoff({ page: 'github-app', organizationId }, { label: t('common.github') });
  };

  const enableCodeReviewer = () => {
    if (checklist.data.connectedPlatform == null) {
      return;
    }
    void (async () => {
      try {
        await codeReviewerToggle.mutateAsync({ isEnabled: true });
        await checklist.refetch();
      } catch {
        // The shared reviewer toggle already announces its failure through a toast.
      }
    })();
  };

  const inviteTeam = () => {
    router.push('/(app)/(tabs)/(3_profile)/organization/invite-member' as Href);
  };

  const backToHub = () => {
    const state = navigation.getState();
    const exit = staleOrganizationScopeExit({
      routes: state.routes,
      currentIndex: state.index,
      hubRouteName: ORGANIZATION_HUB_ROUTE_NAME,
    });
    if (exit === 'hub') {
      router.dismissTo(ORGANIZATION_HUB_PATH);
      return;
    }
    stackSafeRouter.replace(ORGANIZATION_HUB_PATH);
  };

  return (
    <OrganizationSetupView
      state={{
        kind: 'checklist',
        checklist: checklist.data,
        codeReviewerBusy: codeReviewerToggle.isPending,
        onConnectSourceControl: connectSourceControl,
        onEnableCodeReviewer: enableCodeReviewer,
        onInviteTeam: inviteTeam,
        onBackToHub: backToHub,
      }}
    />
  );
}
