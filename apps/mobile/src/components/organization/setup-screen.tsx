/* eslint-disable max-lines -- the setup checklist states, role gate and step navigation share one screen contract */
import { type Href, useNavigation, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { DirectionalArrowLeft } from '@/components/ui/directional-icons';
import { BookOpenCheck, Bot, GitBranch, type LucideIcon, UserPlus } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { NEUTRAL_TINT, toneColor } from '@/lib/agent-color';
import {
  type OrgOnboardingChecklist,
  useOrgOnboardingChecklist,
} from '@/lib/hooks/use-org-billing-queries';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { ORGANIZATION_HUB_PATH, ORGANIZATION_HUB_ROUTE_NAME } from '@/lib/organization-navigation';
import { useOrganization } from '@/lib/organization-context';
import { getCodeReviewerProfilePath } from '@/lib/profile-agent-navigation';

import { staleOrganizationScopeExit } from './organization-scope-model';

type SetupStepKey = OrgOnboardingChecklist['steps'][number]['key'];

/** The navigation object a screen of a Stack sees. */
type StackNavigation = {
  getState: () => { index: number; routes: { name: string }[] };
};

export type OrganizationSetupViewPhase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly isRetrying: boolean }
  | { readonly kind: 'denied' }
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'ready';
      readonly checklist: OrgOnboardingChecklist;
      readonly complete: boolean;
    };

function resolvePhase(
  query: Readonly<{
    isPending: boolean;
    isError: boolean;
    isFetching: boolean;
    data: OrgOnboardingChecklist | undefined;
  }>
): OrganizationSetupViewPhase {
  if (query.isPending) {
    return { kind: 'loading' };
  }
  if (query.isError) {
    return { kind: 'error', isRetrying: query.isFetching };
  }
  if (query.data == null || query.data.steps.length === 0) {
    return { kind: 'empty' };
  }
  return {
    kind: 'ready',
    checklist: query.data,
    complete: query.data.completedCount === query.data.totalCount,
  };
}

const SETUP_STEP_CONTENT = {
  'source-control': {
    titleKey: 'organization.setup.step.sourceControl',
    icon: GitBranch,
  },
  'code-reviewer': {
    titleKey: 'organization.setup.step.codeReviewer',
    icon: Bot,
  },
  'invite-team': {
    titleKey: 'organization.setup.step.inviteTeam',
    icon: UserPlus,
  },
} as const satisfies Record<
  SetupStepKey,
  {
    readonly titleKey:
      | 'organization.setup.step.sourceControl'
      | 'organization.setup.step.codeReviewer'
      | 'organization.setup.step.inviteTeam';
    readonly icon: LucideIcon;
  }
>;

const EMPTY_STEPS = [0, 1, 2] as const;

type OrganizationSetupViewProps = Readonly<{
  phase: OrganizationSetupViewPhase;
  onPressStep: (key: SetupStepKey) => void;
  onRetry: () => void;
  onExit: () => void;
}>;

/** The one setup screen composition, shared by the screen and its dev fixture. */
export function OrganizationSetupView({
  phase,
  onPressStep,
  onRetry,
  onExit,
}: OrganizationSetupViewProps) {
  const { t } = useTranslation();
  const title = t('organization.setup.title');

  if (phase.kind === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <Card>
            <Skeleton className="h-4 w-1/2 rounded bg-muted-soft" />
            <Skeleton className="h-3 w-2/3 rounded bg-muted-soft" />
          </Card>
          <SectionHeaderSkeleton />
          <RowGroup leadingTile>
            {EMPTY_STEPS.map(index => (
              <RowSkeleton key={index} tile subtitle />
            ))}
          </RowGroup>
        </TabScreenScrollView>
      </View>
    );
  }

  if (phase.kind === 'error') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <QueryError
          title={t('organization.setup.loadErrorTitle')}
          message={t('organization.setup.loadErrorMessage')}
          onRetry={onRetry}
          isRetrying={phase.isRetrying}
        />
      </View>
    );
  }

  if (phase.kind === 'denied') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <PermissionDenied description={t('organization.setup.permissionDenied')} showBack={false} />
      </View>
    );
  }

  if (phase.kind === 'empty') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <EmptyState
          icon={BookOpenCheck}
          title={t('organization.setup.emptyTitle')}
          description={t('organization.setup.emptyDescription')}
          action={
            <StateAction
              label={t('organization.setup.exit')}
              icon={DirectionalArrowLeft}
              onPress={onExit}
            />
          }
        />
      </View>
    );
  }

  const { checklist, complete } = phase;
  const summaryTitle = complete
    ? t('organization.setup.completeTitle')
    : t('organization.setup.progressLabel');
  const summaryDescription = complete
    ? t('organization.setup.completeDescription')
    : t('organization.setup.progress', {
        completed: checklist.completedCount,
        total: checklist.totalCount,
      });

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Card>
          <Text variant="heading">{summaryTitle}</Text>
          <Text variant="muted">{summaryDescription}</Text>
          {complete ? (
            <StateAction
              label={t('organization.setup.exit')}
              icon={DirectionalArrowLeft}
              onPress={onExit}
            />
          ) : null}
        </Card>
        <Section label={t('organization.setup.checklistLabel')}>
          <RowGroup leadingTile>
            {checklist.steps.map(step => {
              const content = SETUP_STEP_CONTENT[step.key];
              const subtitle = t(
                step.done ? 'organization.setup.step.done' : 'organization.setup.step.notStarted'
              );
              return (
                <RowFrame
                  key={step.key}
                  icon={content.icon}
                  iconTint={step.done ? toneColor('good') : NEUTRAL_TINT}
                  title={t(content.titleKey)}
                  subtitle={{ text: subtitle }}
                  trailing={{ kind: 'chevron' }}
                  onPress={() => {
                    onPressStep(step.key);
                  }}
                />
              );
            })}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    </View>
  );
}

type OrganizationSetupScreenProps = Readonly<{
  /** Explicit org id from the route's `?org=`, replacing the persisted selection for this render. */
  organizationIdOverride?: string;
}>;

/** The organization onboarding checklist, gated to the billing roles. */
export function OrganizationSetupScreen({ organizationIdOverride }: OrganizationSetupScreenProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const navigation = useNavigation<StackNavigation>();
  const stackSafeRouter = useStackSafeReplace();
  const { organizationId, role, org, isResolving } = useOrgBoundary(organizationIdOverride);
  const { setOrganizationId } = useOrganization();
  const appliedOverrideRef = useRef<string | null>(null);

  useEffect(() => {
    if (organizationIdOverride == null || org == null) {
      return;
    }
    if (appliedOverrideRef.current === organizationIdOverride) {
      return;
    }
    appliedOverrideRef.current = organizationIdOverride;
    setOrganizationId(organizationIdOverride);
  }, [organizationIdOverride, org, setOrganizationId]);

  const allowed = org != null && isMoneyRole(role);
  const query = useOrgOnboardingChecklist(organizationId, allowed);

  useRouteForegroundRefresh([[['organizations', 'getOnboardingChecklist']]]);

  const onExit = useCallback(() => {
    // The route repair (and the create flow when the hub was beneath create)
    // leaves the organization stack as [hub, setup], so replacing with the hub
    // would leave two of them and Back would return to the stale copy instead
    // of leaving the organization flow. Pop over the existing hub when it is
    // already beneath (`dismissTo` dispatches POP_TO, one commit).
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
  }, [navigation, router, stackSafeRouter]);

  const onPressStep = useCallback(
    (key: SetupStepKey) => {
      if (organizationId == null) {
        return;
      }
      if (key === 'source-control') {
        const href =
          `/(app)/(tabs)/(3_profile)/integrations?org=${encodeURIComponent(organizationId)}` as Href;
        router.push(href);
        return;
      }
      if (key === 'code-reviewer') {
        router.push(getCodeReviewerProfilePath(organizationId));
        return;
      }
      router.push('/(app)/(tabs)/(3_profile)/organization/invite-member' as Href);
    },
    [organizationId, router]
  );

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.setup.title')}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={organizationIdOverride}
      />
    );
  }

  if (!allowed) {
    return (
      <OrganizationSetupView
        phase={{ kind: 'denied' }}
        onPressStep={onPressStep}
        onRetry={() => undefined}
        onExit={onExit}
      />
    );
  }

  const phase = resolvePhase(query);

  return (
    <OrganizationSetupView
      phase={phase}
      onPressStep={onPressStep}
      onRetry={() => {
        void query.refetch();
      }}
      onExit={onExit}
    />
  );
}
