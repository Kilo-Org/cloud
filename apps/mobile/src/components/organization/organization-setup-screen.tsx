/* eslint-disable max-lines -- The setup screen owns the four checklist states, the progress readout, the completion summary and the data wrapper on one screen. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import {
  getOrganizationSetupCompletion,
  getOrganizationSetupProgress,
  getOrganizationSetupSteps,
  type OrganizationSetupAction,
  type OrganizationSetupChecklist,
  type OrganizationSetupStepKey,
  type OrganizationSetupSummary,
} from '@/components/organization/organization-setup-model';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  AlertCircle,
  CheckCircle2,
  Code,
  GitBranch,
  ListTodo,
  type LucideIcon,
  RefreshCw,
  UserPlus,
} from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { NEUTRAL_TINT, toneColor } from '@/lib/agent-color';
import { settleReviewerWrite } from '@/lib/hooks/reviewer-settled-refresh';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { MUTATE_WHILE_OFFLINE, SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

const STEP_ICONS = {
  'source-control': GitBranch,
  'code-reviewer': Code,
  'invite-team': UserPlus,
} as const satisfies Record<OrganizationSetupStepKey, LucideIcon>;

type OrganizationSetupViewProps = Readonly<{
  organizationId: string;
  checklist: OrganizationSetupChecklist | undefined;
  summary: OrganizationSetupSummary | undefined;
  isLoading: boolean;
  isError: boolean;
  summaryLoading: boolean;
  summaryError: boolean;
  codeReviewerPending: boolean;
  onRetry: () => void;
  onStepAction: (action: OrganizationSetupAction, href: Href | null) => void;
  onOpenHub: (href: Href) => void;
}>;

function CompletionCreditsNote({
  loading,
  note,
  error,
  onRetry,
}: Readonly<{ loading: boolean; note: string | null; error: boolean; onRetry: () => void }>) {
  const { t } = useTranslation();
  if (loading) {
    return <Skeleton className="h-4 w-56 rounded bg-muted-soft" />;
  }
  if (error) {
    return (
      <View className="flex-row items-center gap-3">
        <Text variant="muted">{t('common.somethingWentWrong')}</Text>
        <StateAction
          label={t('common.retry')}
          icon={RefreshCw}
          onPress={onRetry}
          emphasis="quiet"
        />
      </View>
    );
  }
  if (note == null) {
    return null;
  }
  return <Text variant="muted">{note}</Text>;
}

function OrganizationSetupSkeleton() {
  const { t } = useTranslation();
  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <Skeleton className="h-4 w-56 rounded bg-muted-soft" />
      <Card>
        <Skeleton className="h-5 w-32 rounded bg-muted-soft" />
        <Skeleton className="h-2 w-full rounded-full bg-muted-soft" />
      </Card>
      <Section label={t('organization.setup.checklistTitle')}>
        <RowGroup leadingTile>
          <RowSkeleton tile subtitle rowFrame />
          <RowSkeleton tile subtitle rowFrame />
          <RowSkeleton tile subtitle rowFrame />
        </RowGroup>
      </Section>
    </TabScreenScrollView>
  );
}

/**
 * The setup checklist's presentation: the loading skeleton, the error and
 * empty states, the progress readout, the completion summary and the three
 * actionable rows. The data wrapper below supplies the query state and
 * navigation; the design-gate fixture mounts this view directly.
 */
export function OrganizationSetupView({
  organizationId,
  checklist,
  summary,
  isLoading,
  isError,
  summaryLoading,
  summaryError,
  codeReviewerPending,
  onRetry,
  onStepAction,
  onOpenHub,
}: OrganizationSetupViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const title = t('organization.setup.title');

  if (isLoading) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <OrganizationSetupSkeleton />
      </View>
    );
  }

  if (isError || checklist == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <EmptyState
          icon={AlertCircle}
          title={t('organization.setup.loadErrorTitle')}
          description={t('organization.boundary.loadErrorMessage')}
          action={<StateAction label={t('common.retry')} icon={RefreshCw} onPress={onRetry} />}
        />
      </View>
    );
  }

  if (checklist.steps.length === 0) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <EmptyState
          icon={ListTodo}
          title={t('organization.setup.emptyTitle')}
          description={t('organization.setup.emptyDescription')}
          action={<StateAction label={t('common.retry')} icon={RefreshCw} onPress={onRetry} />}
        />
      </View>
    );
  }

  const progress = getOrganizationSetupProgress(checklist);
  const steps = getOrganizationSetupSteps(checklist, organizationId);
  const completion = getOrganizationSetupCompletion(checklist, summary);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">{t('organization.setup.description')}</Text>
        <Card>
          <Text variant="heading">{progress.label}</Text>
          <View
            className="flex-row gap-2"
            accessibilityRole="progressbar"
            accessibilityLabel={progress.accessibilityLabel}
            accessibilityValue={{
              min: 0,
              max: progress.totalCount,
              now: progress.completedCount,
            }}
          >
            {Array.from({ length: progress.totalCount }, (_, index) => (
              <View
                key={index}
                className={cn(
                  'h-2 flex-1 rounded-full',
                  index < progress.completedCount ? 'bg-primary' : 'bg-muted-soft'
                )}
              />
            ))}
          </View>
        </Card>
        {progress.complete ? (
          <Card>
            <View className="flex-row items-center gap-2">
              <CheckCircle2 size={20} color={colors.good} />
              <Text variant="heading">{completion.title}</Text>
            </View>
            <Text variant="muted">{completion.description}</Text>
            <CompletionCreditsNote
              loading={summaryLoading}
              note={completion.creditsNote}
              error={summaryError}
              onRetry={onRetry}
            />
            <Button
              accessibilityLabel={completion.openOrganizationLabel}
              onPress={() => {
                onOpenHub(completion.hubHref);
              }}
            >
              <Text>{completion.openOrganizationLabel}</Text>
            </Button>
          </Card>
        ) : null}
        <Section label={t('organization.setup.checklistTitle')}>
          <RowGroup leadingTile>
            {steps.map(step => {
              const pending = step.action === 'enable-code-reviewer' && codeReviewerPending;
              const accessibilityLabel = step.done
                ? `${step.title}. ${step.subtitle}. ${t('common.done')}`
                : `${step.title}. ${step.subtitle}`;
              return (
                <RowFrame
                  key={step.key}
                  icon={STEP_ICONS[step.key]}
                  iconTint={step.done ? toneColor('good') : NEUTRAL_TINT}
                  title={step.title}
                  subtitle={{ text: step.subtitle }}
                  trailing={
                    step.done
                      ? { kind: 'value', text: t('common.done'), tone: 'good' }
                      : { kind: 'chevron' }
                  }
                  accessibilityLabel={accessibilityLabel}
                  accessibilityHint={
                    step.action === 'none' || pending ? undefined : step.actionLabel
                  }
                  disabled={step.action === 'none' || pending}
                  onPress={
                    step.action === 'none' || pending
                      ? undefined
                      : () => {
                          onStepAction(step.action, step.href);
                        }
                  }
                  testID={`organization-setup-step-${step.key}`}
                />
              );
            })}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    </View>
  );
}

function useOrganizationSetup(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const checklistQuery = useQuery(
    trpc.organizations.getOnboardingChecklist.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
  const checklist = checklistQuery.data;
  const complete =
    checklist != null &&
    checklist.totalCount > 0 &&
    checklist.completedCount >= checklist.totalCount;
  const summaryQuery = useQuery(
    trpc.organizations.getOnboardingSummary.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null && complete, ...SETTLE_WHILE_OFFLINE }
    )
  );
  const refresh = () => {
    if (!enabled || organizationId == null) {
      return;
    }
    void checklistQuery.refetch();
    void summaryQuery.refetch();
  };
  useRouteForegroundRefresh(
    [[['organizations', 'getOnboardingChecklist']], [['organizations', 'getOnboardingSummary']]],
    { onRefresh: refresh }
  );
  const toggleReviewer = useMutation(
    trpc.organizations.reviewAgent.toggleReviewAgent.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: result => {
        if (!result.success) {
          announcingToast.error(t('codeReviewer.updateFailed'));
          return;
        }
        void checklistQuery.refetch();
        void summaryQuery.refetch();
        announcingToast.success(t('organization.setup.codeReviewerEnabled'));
      },
      onError: error => {
        announcingToast.error(organizationErrorMessage(error, true, 'absent'));
      },
      onSettled: async (_data, _error, variables) => {
        const reviewConfigKey = trpc.organizations.reviewAgent.getReviewConfig.queryOptions({
          organizationId: variables.organizationId,
          platform: variables.platform,
        }).queryKey;
        await settleReviewerWrite(queryClient, variables.organizationId, reviewConfigKey);
      },
    })
  );
  return { checklistQuery, summaryQuery, toggleReviewer, refresh };
}

type OrganizationSetupScreenProps = Readonly<{
  organizationIdOverride?: string;
}>;

/**
 * The organization setup checklist: source control, Code Reviewer and team
 * invites in the same three-step flow the web onboarding wizard uses. A
 * billing role reaches it after creating an organization and can reopen it
 * from the hub; there are no web top-up or payment links on this surface.
 */
export function OrganizationSetupScreen({
  organizationIdOverride,
}: OrganizationSetupScreenProps = {}) {
  const { t } = useTranslation();
  const router = useRouter();
  const { organizationId, role, org, isResolving } = useOrgBoundary(organizationIdOverride);
  const hasBillingRole = isMoneyRole(role);
  const setupEnabled = !isResolving && organizationId != null && org != null && hasBillingRole;
  const { checklistQuery, summaryQuery, toggleReviewer, refresh } = useOrganizationSetup(
    organizationId,
    setupEnabled
  );
  const title = t('organization.setup.title');

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={title}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={organizationIdOverride}
      />
    );
  }

  if (!hasBillingRole) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={ORGANIZATION_HUB_PATH} />
        <PermissionDenied description={t('organization.setup.permissionDenied')} showBack={false} />
      </View>
    );
  }

  const checklist = checklistQuery.data;
  const complete =
    checklist != null &&
    checklist.totalCount > 0 &&
    checklist.completedCount >= checklist.totalCount;

  return (
    <OrganizationSetupView
      organizationId={organizationId}
      checklist={checklist}
      summary={summaryQuery.data}
      isLoading={checklistQuery.isPending}
      isError={checklistQuery.isError && checklistQuery.data == null}
      summaryLoading={
        complete && (summaryQuery.isPending || (summaryQuery.isError && summaryQuery.isFetching))
      }
      summaryError={complete && summaryQuery.isError && summaryQuery.data == null}
      codeReviewerPending={toggleReviewer.isPending}
      onRetry={refresh}
      onStepAction={(action, href) => {
        if (action === 'enable-code-reviewer') {
          const platform = checklist?.connectedPlatform;
          if (platform == null) {
            return;
          }
          toggleReviewer.mutate({
            organizationId,
            platform,
            isEnabled: true,
          });
          return;
        }
        if (href != null) {
          router.push(href);
        }
      }}
      onOpenHub={href => {
        router.dismissTo(href);
      }}
    />
  );
}
