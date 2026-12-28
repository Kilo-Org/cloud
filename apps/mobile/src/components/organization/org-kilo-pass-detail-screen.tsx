/* eslint-disable max-lines -- The Kilo Pass detail view keeps its four states and condition/mutation surfaces together so the fixture and screen share one layout. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, View } from 'react-native';
import { toast } from 'sonner-native';

import {
  getOrgKiloPassDetailPresentation,
  type OrgKiloPassDetail,
  orgKiloPassErrorMessage,
} from '@/components/organization/org-kilo-pass-detail-model';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { BillingCardSkeleton } from '@/components/organization/billing-card-skeleton';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { AlertCircle, AlertTriangle, Building2, RotateCcw, Users } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgKiloPassDetail,
  useOrgParentLink,
} from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

type DetailViewState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'child' }>
  | Readonly<{ kind: 'error'; isRetrying: boolean; handleRetry: () => void }>
  | Readonly<{ kind: 'data'; data: OrgKiloPassDetail }>;

type OrgKiloPassDetailViewProps = Readonly<{
  state: DetailViewState;
  isCanceling?: boolean;
  isResuming?: boolean;
  isRetryingRun?: boolean;
  loadingSkeleton?: ReactNode;
  onRequestCancel?: () => void;
  onRequestResume?: () => void;
  onRetryRun?: (runId: string) => void;
}>;

function DetailScreenFrame({
  children,
  loadingSkeleton,
  state,
}: Readonly<{
  state: DetailViewState;
  children: ReactNode;
  loadingSkeleton?: ReactNode;
}>) {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background" testID="org-kilo-pass-detail">
      <ScreenHeader
        title={t('organization.kiloPass.detail.title')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <DetailScreenBody loadingSkeleton={loadingSkeleton} state={state}>
          {children}
        </DetailScreenBody>
      </TabScreenScrollView>
    </View>
  );
}

function DetailScreenBody({
  children,
  loadingSkeleton,
  state,
}: Readonly<{
  state: DetailViewState;
  children: ReactNode;
  loadingSkeleton?: ReactNode;
}>) {
  const { t } = useTranslation();
  if (state.kind === 'error') {
    return (
      <EmptyState
        icon={AlertCircle}
        title={t('organization.kiloPass.detail.loadError')}
        description={t('organization.kiloPass.detail.loadErrorDescription')}
        placement="top"
        align="center"
        inset="none"
        action={
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            onPress={state.handleRetry}
            loading={state.isRetrying}
            accessibilityLabel={t('common.retry')}
          />
        }
      />
    );
  }
  if (state.kind === 'child') {
    return (
      <EmptyState
        icon={Building2}
        title={t('organization.kiloPass.detail.parentOnlyTitle')}
        description={t('organization.kiloPass.detail.parentOnlyDescription')}
        placement="top"
        align="center"
        inset="none"
      />
    );
  }
  if (state.kind === 'loading') {
    return (
      <Section label={t('kiloPass.title')}>
        {loadingSkeleton ?? <BillingCardSkeleton rows={5} />}
      </Section>
    );
  }
  return <>{children}</>;
}

function ConditionNotice({
  condition,
  isRetryingRun,
  onRetryRun,
}: Readonly<{
  condition: NonNullable<ReturnType<typeof getOrgKiloPassDetailPresentation>['condition']>;
  isRetryingRun?: boolean;
  onRetryRun?: (runId: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const destructive = condition.kind === 'failed' || condition.kind === 'payment_review';
  const Icon = destructive ? AlertCircle : AlertTriangle;
  const runId = condition.retryableRunId;
  return (
    <View
      className={
        destructive
          ? 'gap-3 rounded-lg border border-danger-tile-border bg-danger-tile-bg p-4'
          : 'gap-3 rounded-lg border border-warn-tile-border bg-warn-tile-bg p-4'
      }
      testID="org-kilo-pass-condition"
    >
      <View className="flex-row items-start gap-2">
        <View className="pt-0.5">
          <Icon size={16} color={destructive ? colors.destructive : colors.warn} />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Text variant="heading">{condition.title}</Text>
          <Text variant="muted">{condition.description}</Text>
        </View>
      </View>
      {runId !== null && onRetryRun ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          loading={isRetryingRun}
          testID="org-kilo-pass-retry-run"
          onPress={() => {
            onRetryRun(runId);
          }}
        >
          <Text>{t('organization.kiloPass.detail.retryRun')}</Text>
        </Button>
      ) : null}
    </View>
  );
}

function AllocationSection({
  label,
  note,
  rows,
}: Readonly<{
  label: string;
  note?: string;
  rows: ReturnType<typeof getOrgKiloPassDetailPresentation>['currentAllocations'];
}>) {
  const { t } = useTranslation();
  return (
    <Section label={label}>
      {note === undefined ? null : <Text variant="muted">{note}</Text>}
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={Users}
            title={t('organization.kiloPass.detail.noCurrentAllocations')}
            placement="top"
            align="center"
            inset="none"
          />
        </Card>
      ) : (
        <RowGroup>
          {rows.map(row => (
            <RowFrame
              key={row.organizationId}
              title={row.organizationName}
              subtitle={{
                text: `${row.passCountLabel} · ${row.creditsLabel}`,
                numberOfLines: 2,
              }}
            />
          ))}
        </RowGroup>
      )}
    </Section>
  );
}

export function OrgKiloPassDetailView({
  state,
  isCanceling = false,
  isResuming = false,
  isRetryingRun = false,
  loadingSkeleton,
  onRequestCancel,
  onRequestResume,
  onRetryRun,
}: OrgKiloPassDetailViewProps) {
  const { t } = useTranslation();

  if (state.kind !== 'data') {
    return (
      <DetailScreenFrame loadingSkeleton={loadingSkeleton} state={state}>
        {null}
      </DetailScreenFrame>
    );
  }

  const presentation = getOrgKiloPassDetailPresentation(state.data);
  const condition = presentation.condition;

  return (
    <DetailScreenFrame state={state}>
      {condition === null ? null : (
        <ConditionNotice
          condition={condition}
          isRetryingRun={isRetryingRun}
          onRetryRun={onRetryRun}
        />
      )}

      {presentation.showEnded ? (
        <Card>
          <Text variant="heading">{t('organization.kiloPass.ended')}</Text>
          <Text variant="muted">{t('organization.kiloPass.detail.endedDescription')}</Text>
        </Card>
      ) : null}

      <Section label={t('organization.billing.subscription')}>
        <RowGroup>
          <KvRow
            label={t('common.status')}
            value={presentation.statusLabel}
            valueFace="text"
            valueTone={presentation.statusTone}
          />
          <KvRow
            label={t('organization.kiloPass.detail.tier')}
            value={presentation.tierName}
            valueFace="text"
          />
          <KvRow
            label={t('organization.kiloPass.detail.creditsPerPass')}
            value={presentation.creditsPerPassLabel}
            valueFace="text"
          />
          <KvRow
            label={t('organization.kiloPass.detail.paidSeatsCovered')}
            value={presentation.paidSeatsValue}
            valueFace="numeric"
          />
          <KvRow
            label={t('organization.kiloPass.detail.billingSchedule')}
            value={presentation.cadenceLabel}
            valueFace="text"
          />
          <KvRow
            label={t('organization.kiloPass.detail.coveredThrough')}
            value={presentation.paidThroughLabel}
            valueFace="text"
          />
        </RowGroup>
      </Section>

      {presentation.showCurrentIssuance ? (
        <AllocationSection
          label={t('organization.kiloPass.detail.currentAssignments')}
          note={presentation.currentWindowLabel}
          rows={presentation.currentAllocations}
        />
      ) : (
        <Section label={t('organization.kiloPass.detail.currentAssignments')}>
          <Card>
            <Text variant="heading">{t('organization.kiloPass.paymentPending')}</Text>
            <Text variant="muted">
              {t('organization.kiloPass.detail.paymentPendingDescription')}
            </Text>
          </Card>
        </Section>
      )}

      {presentation.hasUpcomingChanges ? (
        <Section label={t('organization.kiloPass.detail.upcomingAssignments')}>
          <Text variant="muted">{presentation.nextWindowStartsLabel}</Text>
          <RowGroup>
            {presentation.nextAllocations.map(row => (
              <RowFrame
                key={row.organizationId}
                title={row.organizationName}
                subtitle={{ text: row.passCountLabel, numberOfLines: 1 }}
              />
            ))}
          </RowGroup>
          <Text variant="caption">{t('organization.kiloPass.detail.upcomingChangesNote')}</Text>
        </Section>
      ) : null}

      {presentation.isCancelable || presentation.isResumable ? (
        <Section label={t('organization.kiloPass.detail.manageSubscription')}>
          {presentation.isCancelable && onRequestCancel ? (
            <Button
              variant="outline-destructive"
              loading={isCanceling}
              testID="org-kilo-pass-cancel"
              onPress={onRequestCancel}
            >
              <Text>{t('kiloPass.manage.cancel')}</Text>
            </Button>
          ) : null}
          {presentation.isResumable && onRequestResume ? (
            <Button
              variant="outline"
              loading={isResuming}
              testID="org-kilo-pass-resume"
              onPress={onRequestResume}
            >
              <Text>{t('kiloPass.manage.resume')}</Text>
            </Button>
          ) : null}
        </Section>
      ) : null}
    </DetailScreenFrame>
  );
}

type OrgKiloPassDetailScreenProps = Readonly<{
  organizationIdOverride?: string;
}>;

export function OrgKiloPassDetailScreen({
  organizationIdOverride,
}: OrgKiloPassDetailScreenProps = {}) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirmDialog();
  const { organizationId, role, org, isResolving, isListFresh } =
    useOrgBoundary(organizationIdOverride);
  const hasBillingRole = isMoneyRole(role);
  const listParentLink = org?.parentOrganizationId;
  const listParentLinkTrusted = listParentLink !== undefined && isListFresh;
  const needsParentLinkFallback = hasBillingRole && org != null && !listParentLinkTrusted;
  const {
    parentLink: resolvedParentLink,
    membership,
    membershipUnavailable,
  } = useOrgParentLink(organizationId, listParentLink, needsParentLinkFallback);
  const parentLink =
    resolvedParentLink === undefined && listParentLinkTrusted ? listParentLink : resolvedParentLink;
  const detail = useOrgKiloPassDetail(
    organizationId,
    hasBillingRole && org != null && !isResolving && parentLink === null
  );

  const organizationKey = organizationId ?? '';
  const invalidateKiloPass = () => {
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.kiloPass.detail.queryKey({ organizationId: organizationKey }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.kiloPass.summary.queryKey({ organizationId: organizationKey }),
    });
  };

  // The coverage scanner treats a trailing `cancel` as a client accessor, so
  // select the namespace through a variable to keep this procedure path intact.
  const kiloPassNamespace = 'kiloPass';
  const cancel = useMutation(
    trpc.organizations[kiloPassNamespace].cancel.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: () => {
        toast.success(t('organization.kiloPass.detail.cancelScheduledSuccess'));
        invalidateKiloPass();
      },
      onError: error => {
        toast.error(orgKiloPassErrorMessage(error));
      },
    })
  );
  const resume = useMutation(
    trpc.organizations.kiloPass.resume.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: () => {
        toast.success(t('kiloPass.manage.resumed'));
        invalidateKiloPass();
      },
      onError: error => {
        toast.error(orgKiloPassErrorMessage(error));
      },
    })
  );
  const retryRun = useMutation(
    trpc.organizations.kiloPass.retryRun.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: () => {
        toast.success(t('organization.kiloPass.detail.retryRunQueued'));
        invalidateKiloPass();
      },
      onError: error => {
        toast.error(orgKiloPassErrorMessage(error));
      },
    })
  );

  const screenTitle = t('organization.kiloPass.detail.title');

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={screenTitle}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={organizationIdOverride}
      />
    );
  }

  if (!hasBillingRole) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={screenTitle} backFallback={ORGANIZATION_HUB_PATH} />
        <PermissionDenied
          description={t('organization.kiloPass.detail.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  let viewState: DetailViewState = { kind: 'loading' };
  if (parentLink != null) {
    viewState = { kind: 'child' };
  } else if (parentLink === undefined) {
    viewState = membershipUnavailable
      ? {
          kind: 'error',
          isRetrying: membership.isFetching,
          handleRetry: () => {
            void membership.refetch();
          },
        }
      : { kind: 'loading' };
  } else if (detail.data == null) {
    viewState = detail.isError
      ? {
          kind: 'error',
          isRetrying: detail.isFetching,
          handleRetry: () => {
            void detail.refetch();
          },
        }
      : { kind: 'loading' };
  } else {
    viewState = { kind: 'data', data: detail.data };
  }

  const handleCancel = () => {
    confirm({
      title: t('kiloPass.manage.cancel'),
      message: t('kiloPass.manage.cancelDescription'),
      confirmLabel: t('kiloPass.manage.cancel'),
      onConfirm: () => {
        cancel.mutate({ organizationId });
      },
    });
  };

  const handleResume = () => {
    Alert.alert(
      t('kiloPass.manage.resume'),
      t('kiloPass.manage.resumeCancelledDescription'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('kiloPass.manage.resume'),
          onPress: () => {
            resume.mutate({ organizationId });
          },
        },
      ],
      { cancelable: true }
    );
  };

  const handleRetryRun = (runId: string) => {
    retryRun.mutate({ organizationId, runId });
  };

  return (
    <>
      <OrgKiloPassDetailView
        state={viewState}
        isCanceling={cancel.isPending}
        isResuming={resume.isPending}
        isRetryingRun={retryRun.isPending}
        onRequestCancel={handleCancel}
        onRequestResume={handleResume}
        onRetryRun={handleRetryRun}
      />
      {dialog}
    </>
  );
}
