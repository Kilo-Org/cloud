/* eslint-disable max-lines -- The setup screen keeps its four data states, progress card,
   step actions, and refetch wiring in one module so their state mapping stays in step. */
import { useMutation } from '@tanstack/react-query';
import { type Href, useRouter } from 'expo-router';
import { type ReactNode, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  AlertCircle,
  CheckCircle2,
  GitBranch,
  type LucideIcon,
  RotateCcw,
  Sparkles,
  UserPlus,
} from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { type RowTrailingSpec } from '@/components/ui/row-trailing';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useOrgBoundary, useOrgOnboardingChecklist } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useRouteFocused } from '@/lib/navigation/route-focus';
import {
  organizationSetupProgress,
  type OrganizationSetupProgress,
  type OrganizationSetupStepKey,
} from '@/lib/organization-onboarding';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

const INTEGRATIONS_PATH = '/(app)/(tabs)/(3_profile)/integrations';
const INVITE_MEMBER_PATH = '/(app)/(tabs)/(3_profile)/organization/invite-member';

const STEP_CONTENT = {
  'source-control': {
    icon: GitBranch,
    titleKey: 'organization.setup.steps.sourceControl.title',
    descriptionKey: 'organization.setup.steps.sourceControl.description',
  },
  'code-reviewer': {
    icon: Sparkles,
    titleKey: 'organization.setup.steps.codeReviewer.title',
    descriptionKey: 'organization.setup.steps.codeReviewer.description',
  },
  'invite-team': {
    icon: UserPlus,
    titleKey: 'organization.setup.steps.inviteTeam.title',
    descriptionKey: 'organization.setup.steps.inviteTeam.description',
  },
} as const satisfies Record<
  OrganizationSetupStepKey,
  { icon: LucideIcon; titleKey: string; descriptionKey: string }
>;

function SetupProgressCard({ progress }: Readonly<{ progress: OrganizationSetupProgress }>) {
  const { t } = useTranslation();

  return (
    <Card>
      <View className="flex-row items-end justify-between gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text variant="eyebrow">{t('organization.setup.progressLabel')}</Text>
          <Text variant="muted">
            {progress.isComplete
              ? t('organization.setup.progressCompleteDescription')
              : t('organization.setup.progressDescription')}
          </Text>
        </View>
        <Text variant="heading" className="tabular-nums">
          {progress.completedCount}/{progress.totalCount}
        </Text>
      </View>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={t('organization.setup.progressA11y', {
          completed: progress.completedCount,
          total: progress.totalCount,
        })}
        accessibilityValue={{
          min: 0,
          max: progress.totalCount,
          now: progress.completedCount,
        }}
        className="flex-row gap-1.5"
      >
        {progress.steps.map(step => (
          <View
            key={step.key}
            className={cn('h-1.5 flex-1 rounded-full', step.done ? 'bg-primary' : 'bg-muted-soft')}
          />
        ))}
      </View>
    </Card>
  );
}

type SetupStepRowProps = Readonly<{
  step: { key: OrganizationSetupStepKey; done: boolean };
  connectedPlatform: 'github' | null;
  enablingCodeReviewer: boolean;
  onOpenIntegrations: () => void;
  onEnableCodeReviewer: () => void;
  onOpenInviteMember: () => void;
}>;

type SetupStepTrailing = Readonly<{
  trailing: RowTrailingSpec;
  onPress?: () => void;
}>;

function SetupStepRow({
  step,
  connectedPlatform,
  enablingCodeReviewer,
  onOpenIntegrations,
  onEnableCodeReviewer,
  onOpenInviteMember,
}: SetupStepRowProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const content = STEP_CONTENT[step.key];
  const title = t(content.titleKey);
  const description = t(content.descriptionKey);

  const resolveTrailing = (): SetupStepTrailing => {
    if (step.done) {
      return {
        trailing: {
          kind: 'node',
          node: <CheckCircle2 size={18} color={colors.good} />,
        },
      };
    }
    if (step.key === 'source-control') {
      return { trailing: { kind: 'chevron' }, onPress: onOpenIntegrations };
    }
    if (step.key === 'code-reviewer' && connectedPlatform !== null) {
      return {
        trailing: {
          kind: 'action',
          label: t('organization.setup.enableCodeReviewerAction'),
          onPress: onEnableCodeReviewer,
          disabled: enablingCodeReviewer,
          accessibilityState: {
            busy: enablingCodeReviewer,
            disabled: enablingCodeReviewer,
          },
        },
      };
    }
    if (step.key === 'code-reviewer') {
      return {
        trailing: {
          kind: 'action',
          label: t('organization.setup.connectSourceControlAction'),
          onPress: onOpenIntegrations,
        },
      };
    }
    return {
      trailing: {
        kind: 'action',
        label: t('organization.setup.inviteTeamAction'),
        onPress: onOpenInviteMember,
      },
    };
  };
  const { trailing, onPress } = resolveTrailing();

  const accessibilityLabel = step.done ? `${title}. ${t('organization.setup.done')}` : undefined;

  return (
    <RowFrame
      icon={content.icon}
      title={title}
      subtitle={{ text: description, numberOfLines: 2 }}
      trailing={trailing}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel}
      testID={`organization-setup-${step.key}`}
    />
  );
}

function SetupLoadingState() {
  return (
    <>
      <Card>
        <Skeleton className="h-4 w-40 rounded bg-muted-soft" />
        <Skeleton className="h-3 w-56 max-w-full rounded bg-muted-soft" />
        <View className="flex-row gap-1.5">
          <Skeleton className="h-1.5 flex-1 rounded-full bg-muted-soft" />
          <Skeleton className="h-1.5 flex-1 rounded-full bg-muted-soft" />
          <Skeleton className="h-1.5 flex-1 rounded-full bg-muted-soft" />
        </View>
      </Card>
      <RowGroup leadingTile>
        <RowSkeleton tile subtitle />
        <RowSkeleton tile subtitle />
        <RowSkeleton tile subtitle />
      </RowGroup>
    </>
  );
}

type OrganizationSetupChecklistViewProps = Readonly<{
  isLoading: boolean;
  isError: boolean;
  isRetrying: boolean;
  progress: OrganizationSetupProgress | undefined;
  connectedPlatform: 'github' | null;
  enablingCodeReviewer: boolean;
  onRetry: () => void;
  onOpenIntegrations: () => void;
  onEnableCodeReviewer: () => void;
  onOpenInviteMember: () => void;
  onOpenHub: () => void;
}>;

export function OrganizationSetupChecklistView({
  isLoading,
  isError,
  isRetrying,
  progress,
  connectedPlatform,
  enablingCodeReviewer,
  onRetry,
  onOpenIntegrations,
  onEnableCodeReviewer,
  onOpenInviteMember,
  onOpenHub,
}: OrganizationSetupChecklistViewProps) {
  const { t } = useTranslation();

  let body: ReactNode = null;
  if (isLoading) {
    body = <SetupLoadingState />;
  } else if (isError || progress === undefined) {
    body = (
      <EmptyState
        icon={AlertCircle}
        title={t('organization.setup.errorTitle')}
        description={t('organization.setup.errorDescription')}
        placement="top"
        action={
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            onPress={onRetry}
            loading={isRetrying}
          />
        }
      />
    );
  } else {
    const stepRows = progress.steps.map(step => (
      <SetupStepRow
        key={step.key}
        step={step}
        connectedPlatform={connectedPlatform}
        enablingCodeReviewer={enablingCodeReviewer}
        onOpenIntegrations={onOpenIntegrations}
        onEnableCodeReviewer={onEnableCodeReviewer}
        onOpenInviteMember={onOpenInviteMember}
      />
    ));
    const progressCard = <SetupProgressCard progress={progress} />;
    const stepGroup = <RowGroup leadingTile>{stepRows}</RowGroup>;
    body = progress.isComplete ? (
      <>
        {progressCard}
        <Card>
          <Text variant="heading">{t('organization.setup.completedTitle')}</Text>
          <Text variant="muted">
            {t('organization.setup.completedDescription', {
              completed: progress.completedCount,
              total: progress.totalCount,
            })}
          </Text>
          <Button onPress={onOpenHub} accessibilityLabel={t('organization.setup.openOrganization')}>
            <Text>{t('organization.setup.openOrganization')}</Text>
          </Button>
        </Card>
        {stepGroup}
      </>
    ) : (
      <>
        {progressCard}
        {stepGroup}
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.setup.title')} backFallback={ORGANIZATION_HUB_PATH} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {body}
      </TabScreenScrollView>
    </View>
  );
}

export function OrganizationSetupScreen() {
  const router = useRouter();
  const trpc = useTRPC();
  const { t } = useTranslation();
  const { organizationId, org, isResolving } = useOrgBoundary();
  const checklist = useOrgOnboardingChecklist(organizationId);
  const routeFocused = useRouteFocused();
  const hasFocused = useRef(false);
  const wasRouteFocused = useRef(routeFocused);
  const refetchChecklist = useRef(checklist.refetch);

  useEffect(() => {
    refetchChecklist.current = checklist.refetch;
  });

  useEffect(() => {
    const previous = wasRouteFocused.current;
    wasRouteFocused.current = routeFocused;
    if (!routeFocused) {
      return;
    }
    const regainedFocus = hasFocused.current && !previous;
    hasFocused.current = true;
    if (!regainedFocus || organizationId == null) {
      return;
    }
    void refetchChecklist.current();
  }, [organizationId, routeFocused]);

  const enableCodeReviewer = useMutation(
    trpc.organizations.reviewAgent.toggleReviewAgent.mutationOptions({
      onSuccess: async result => {
        if (!result.success) {
          toast.error(t('organization.setup.enableCodeReviewerFailed'));
        }
        await checklist.refetch();
      },
      onError: error => {
        toast.error(
          knownServerErrorMessage(error) ?? t('organization.setup.enableCodeReviewerFailed')
        );
      },
    })
  );

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.setup.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  const connectedPlatform = checklist.data?.connectedPlatform ?? null;
  const progress = checklist.data ? organizationSetupProgress(checklist.data) : undefined;

  const openIntegrations = () => {
    router.push(`${INTEGRATIONS_PATH}?org=${organizationId}` as Href);
  };
  const openInviteMember = () => {
    router.push(INVITE_MEMBER_PATH as Href);
  };
  const enableCodeReviewerAction = () => {
    if (connectedPlatform === null || enableCodeReviewer.isPending) {
      return;
    }
    enableCodeReviewer.mutate({
      organizationId,
      platform: connectedPlatform,
      isEnabled: true,
    });
  };

  return (
    <OrganizationSetupChecklistView
      isLoading={checklist.isLoading}
      isError={checklist.isError}
      isRetrying={checklist.isFetching}
      progress={progress}
      connectedPlatform={connectedPlatform}
      enablingCodeReviewer={enableCodeReviewer.isPending}
      onRetry={() => {
        void checklist.refetch();
      }}
      onOpenIntegrations={openIntegrations}
      onEnableCodeReviewer={enableCodeReviewerAction}
      onOpenInviteMember={openInviteMember}
      onOpenHub={() => {
        router.dismissTo(ORGANIZATION_HUB_PATH);
      }}
    />
  );
}
