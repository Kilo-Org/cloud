/* eslint-disable max-lines -- one screen owns its presentational view, live container, role-gated controls, and all four states. */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import {
  AlertCircle,
  CheckCircle2,
  GitCommit,
  Link2,
  type LucideIcon,
  ShieldCheck,
  TriangleAlert,
} from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { bitbucketConnectHref } from '@/lib/bitbucket-connect-navigation';
import { type BitbucketIntegrationStatus } from '@/lib/code-reviewer-bitbucket';
import {
  useBitbucketIntegrationStatus,
  useRefreshBitbucketRepositories,
} from '@/lib/hooks/use-bitbucket';
import { useDisconnectIntegration } from '@/lib/hooks/use-integrations';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  bitbucketControlsDescription,
  bitbucketMethodLabelKey,
  bitbucketReadOnlyNoticeKey,
  bitbucketRecoveryGuidance,
  bitbucketRefreshFailureStatus,
  bitbucketRefreshFeedbackCopy,
  type BitbucketRepositoryRefreshFailure,
  bitbucketStatusBadge,
} from '@/lib/integrations/bitbucket-details';
import { providerLabelKey } from '@/lib/integrations/provider-catalog';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { connectedServicesHref, PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { isPermissionDeniedError, readTrpcErrorField, trpcErrorVariant } from '@/lib/trpc-error';
import { cn, parseTimestamp, timeAgo } from '@/lib/utils';

export type BitbucketDetailsLoadState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; error: unknown; retrying: boolean }>
  | Readonly<{ kind: 'ready'; status: BitbucketIntegrationStatus; refetchError: boolean }>;

type BitbucketRefreshFeedbackView =
  | Readonly<{ kind: 'idle' }>
  | Readonly<{ kind: 'refreshing' }>
  | Readonly<{ kind: 'result'; status: BitbucketRepositoryRefreshFailure }>
  | Readonly<{ kind: 'failed'; message: string }>;

type BitbucketIntegrationDetailsViewProps = Readonly<{
  organizationId: string;
  load: BitbucketDetailsLoadState;
  refreshFeedback: BitbucketRefreshFeedbackView;
  disconnecting: boolean;
  onRetry: () => void;
  onOpenConnect: () => void;
  onRefreshRepositories: (integrationId: string) => void;
  onDisconnect: (integrationId: string, method: BitbucketIntegrationStatus['method']) => void;
}>;

type NoticeTone = 'info' | 'warn' | 'danger';

const NOTICE_TILE_CLASS = {
  info: 'border-border bg-secondary',
  warn: 'border-warn-tile-border bg-warn-tile-bg',
  danger: 'border-danger-tile-border bg-danger-tile-bg',
} as const;

const NOTICE_TITLE_CLASS = {
  info: 'text-foreground',
  warn: 'text-warn',
  danger: 'text-destructive',
} as const;

function formatTimestampValue(timestamp: string | null, fallback: string): string {
  if (timestamp === null) {
    return fallback;
  }
  const parsed = parseTimestamp(timestamp);
  return Number.isNaN(parsed.getTime()) ? fallback : timeAgo(parsed);
}

function DetailNotice({
  tone,
  icon: Icon,
  title,
  children,
}: Readonly<{
  tone: NoticeTone;
  icon: LucideIcon;
  title: string;
  children: string;
}>) {
  const colors = useThemeColors();
  let iconColor = colors.mutedForeground;
  if (tone === 'danger') {
    iconColor = colors.destructive;
  } else if (tone === 'warn') {
    iconColor = colors.warn;
  }
  return (
    <View
      accessibilityRole="alert"
      className={cn('rounded-xl border p-4', NOTICE_TILE_CLASS[tone])}
    >
      <View className="flex-row items-start gap-2">
        <Icon size={16} color={iconColor} />
        <View className="min-w-0 flex-1 gap-1">
          <Text className={cn('text-base font-medium', NOTICE_TITLE_CLASS[tone])}>{title}</Text>
          <Text className="text-sm text-foreground">{children}</Text>
        </View>
      </View>
    </View>
  );
}

function StatusBadge({ status }: Readonly<{ status: BitbucketIntegrationStatus['status'] }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const badge = bitbucketStatusBadge(status);
  const connected = badge.tone === 'good';
  return (
    <View
      className={cn(
        'shrink-0 flex-row items-center gap-1 rounded-full border px-2 py-0.5',
        connected
          ? 'border-good-tile-border bg-good-tile-bg'
          : 'border-warn-tile-border bg-warn-tile-bg'
      )}
    >
      {connected ? (
        <CheckCircle2 size={12} color={colors.good} />
      ) : (
        <AlertCircle size={12} color={colors.warn} />
      )}
      <Text variant="caption" className={connected ? 'text-good' : 'text-warn'}>
        {t(badge.labelKey)}
      </Text>
    </View>
  );
}

function WorkspaceStatusSection({ status }: Readonly<{ status: BitbucketIntegrationStatus }>) {
  const { t } = useTranslation();
  const notAvailable = t('integrations.bitbucketDetails.notAvailable');
  const authorizedNickname =
    status.method === 'oauth' && 'authorizingNickname' in status
      ? status.authorizingNickname
      : null;
  return (
    <Section label={t('integrations.bitbucketDetails.workspaceStatus')}>
      <RowGroup>
        <KvRow
          label={t('integrations.bitbucketDetails.methodLabel')}
          value={t(bitbucketMethodLabelKey(status.method))}
          valueFace="text"
        />
        {status.method === 'oauth' ? (
          <KvRow
            label={t('integrations.bitbucketDetails.authorizedAccount')}
            value={authorizedNickname ?? notAvailable}
          />
        ) : null}
        <KvRow
          label={t('integrations.bitbucketDetails.displayName')}
          value={status.workspace?.displayName ?? notAvailable}
          valueFace="text"
          valueEllipsizeMode="tail"
        />
        <KvRow
          label={t('integrations.bitbucketDetails.canonicalSlug')}
          value={status.workspace?.slug ?? notAvailable}
        />
        <KvRow
          label={t('integrations.bitbucketDetails.workspaceUuid')}
          value={status.workspace?.uuid ?? notAvailable}
        />
        {status.method === 'workspace_access_token' ? (
          <KvRow
            label={t('integrations.bitbucketDetails.lastValidation')}
            value={formatTimestampValue(
              status.lastValidatedAt,
              t('integrations.bitbucketDetails.notRecorded')
            )}
            valueFace="text"
            valueEllipsizeMode="tail"
          />
        ) : null}
      </RowGroup>
    </Section>
  );
}

function RefreshFeedbackNotice({
  status,
  feedback,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  feedback: BitbucketRefreshFeedbackView;
}>) {
  const { t } = useTranslation();
  if (feedback.kind === 'failed') {
    return (
      <DetailNotice
        tone="danger"
        icon={AlertCircle}
        title={t('integrations.bitbucketDetails.refresh.failedTitle')}
      >
        {feedback.message}
      </DetailNotice>
    );
  }
  if (feedback.kind !== 'result') {
    return null;
  }
  const copy = bitbucketRefreshFeedbackCopy(t, feedback.status, status.method);
  return (
    <DetailNotice tone="warn" icon={AlertCircle} title={copy.title}>
      {copy.description}
    </DetailNotice>
  );
}

function RepositoryCacheSection({
  status,
  integrationId,
  refreshing,
  onRefreshRepositories,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  integrationId: string;
  refreshing: boolean;
  onRefreshRepositories: (integrationId: string) => void;
}>) {
  const { t } = useTranslation();
  const cache = status.repositoryCache;
  const lastSync = formatTimestampValue(
    cache.syncedAt,
    t('integrations.bitbucketDetails.notYetSynced')
  );
  let cacheContent: ReactNode = null;
  if (cache.status === 'uninitialized') {
    cacheContent = (
      <Text variant="muted">
        {status.canManage
          ? t('integrations.bitbucketDetails.cacheUninitializedManage')
          : t('integrations.bitbucketDetails.cacheUninitializedReadOnly')}
      </Text>
    );
  } else if (cache.repositories.length === 0) {
    cacheContent = <Text variant="muted">{t('integrations.bitbucketDetails.cacheEmpty')}</Text>;
  } else {
    cacheContent = (
      <RowGroup>
        {cache.repositories.map(repository => (
          <RowFrame
            key={repository.id}
            title={repository.fullName}
            titleClassName="font-mono-medium"
            trailing={{
              kind: 'badge',
              label: repository.private
                ? t('integrations.bitbucketDetails.private')
                : t('integrations.bitbucketDetails.public'),
            }}
          />
        ))}
      </RowGroup>
    );
  }
  return (
    <Section label={t('integrations.bitbucketDetails.repositoryCache')}>
      <View className="flex-row flex-wrap items-center justify-between gap-3">
        <Text variant="caption" className="min-w-0 flex-1">
          {t('integrations.bitbucketDetails.lastSync', { time: lastSync })}
        </Text>
        {status.canManage ? (
          <Button
            size="sm"
            variant="outline"
            loading={refreshing}
            disabled={refreshing || status.status !== 'connected'}
            accessibilityLabel={t('agentChat.newSession.refreshRepositories')}
            onPress={() => {
              onRefreshRepositories(integrationId);
            }}
          >
            <Text>{t('agentChat.newSession.refreshRepositories')}</Text>
          </Button>
        ) : null}
      </View>
      {cacheContent}
    </Section>
  );
}

function IntegrationControlsSection({
  status,
  integrationId,
  disconnecting,
  onOpenConnect,
  onDisconnect,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  integrationId: string;
  disconnecting: boolean;
  onOpenConnect: () => void;
  onDisconnect: (integrationId: string, method: BitbucketIntegrationStatus['method']) => void;
}>) {
  const { t } = useTranslation();
  const description = bitbucketControlsDescription(t, {
    method: status.method,
    recoveryAction: status.recoveryAction,
  });
  const replacementAvailable =
    status.method === 'workspace_access_token' &&
    (status.status === 'connected' || status.recoveryAction === 'replace_token');
  return (
    <Section label={t('integrations.bitbucketDetails.controlsTitle')}>
      {description === null ? null : <Text variant="muted">{description}</Text>}
      <View className="flex-row flex-wrap gap-3">
        {replacementAvailable ? (
          <Button size="sm" variant="outline" onPress={onOpenConnect}>
            <Text>{t('integrations.bitbucketDetails.replaceToken')}</Text>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="destructive"
          loading={disconnecting}
          accessibilityLabel={t('integrations.disconnect')}
          onPress={() => {
            onDisconnect(integrationId, status.method);
          }}
        >
          <Text>{t('integrations.disconnect')}</Text>
        </Button>
      </View>
    </Section>
  );
}

function NotConnectedState({
  canManage,
  onOpenConnect,
}: Readonly<{ canManage: boolean; onOpenConnect: () => void }>) {
  const { t } = useTranslation();
  return (
    <EmptyState
      icon={GitCommit}
      title={t('prReview.connect.bitbucketNotConnectedTitle')}
      description={
        canManage
          ? t('integrations.bitbucketDetails.notConnectedDescription')
          : t('prReview.connect.bitbucketAdminOnlyDescription')
      }
      action={
        canManage ? (
          <StateAction label={t('common.connectBitbucket')} icon={Link2} onPress={onOpenConnect} />
        ) : undefined
      }
    />
  );
}

function ReadyDetails({
  status,
  refetchError,
  refreshFeedback,
  disconnecting,
  onOpenConnect,
  onRefreshRepositories,
  onDisconnect,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  refetchError: boolean;
  refreshFeedback: BitbucketRefreshFeedbackView;
  disconnecting: boolean;
  onOpenConnect: () => void;
  onRefreshRepositories: (integrationId: string) => void;
  onDisconnect: (integrationId: string, method: BitbucketIntegrationStatus['method']) => void;
}>) {
  const { t } = useTranslation();
  const integrationId = status.integrationId;
  if (integrationId === null) {
    return <NotConnectedState canManage={status.canManage} onOpenConnect={onOpenConnect} />;
  }
  const unexpectedScopes =
    status.method === 'workspace_access_token' ? status.unexpectedScopes : [];
  return (
    <DetailScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <Card>
        <View className="flex-row items-start justify-between gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <Text variant="heading">{t(providerLabelKey('bitbucket'))}</Text>
            <Text variant="muted">
              {t(
                status.method === 'oauth'
                  ? 'integrations.bitbucketDetails.descriptionOAuth'
                  : 'integrations.bitbucketDetails.descriptionToken'
              )}
            </Text>
          </View>
          <StatusBadge status={status.status} />
        </View>
      </Card>
      {refetchError ? (
        <DetailNotice
          tone="warn"
          icon={AlertCircle}
          title={t('integrations.bitbucketDetails.refetchFailedTitle')}
        >
          {t('integrations.bitbucketDetails.refetchFailedDescription')}
        </DetailNotice>
      ) : null}
      {unexpectedScopes.length > 0 ? (
        <DetailNotice
          tone="warn"
          icon={TriangleAlert}
          title={t('integrations.bitbucketDetails.unexpectedScopesTitle')}
        >
          {t('integrations.bitbucketDetails.unexpectedScopesDescription', {
            scopes: unexpectedScopes.join(', '),
          })}
        </DetailNotice>
      ) : null}
      {status.status === 'reconnect_required' ? (
        <DetailNotice
          tone="danger"
          icon={AlertCircle}
          title={t('integrations.bitbucketDetails.reconnectTitle')}
        >
          {bitbucketRecoveryGuidance(t, {
            method: status.method,
            recoveryAction: status.recoveryAction,
            invalidationReason: status.invalidationReason,
            canManage: status.canManage,
          })}
        </DetailNotice>
      ) : null}
      {status.status === 'workspace_selection_required' ? (
        <DetailNotice
          tone="warn"
          icon={ShieldCheck}
          title={t('integrations.bitbucketDetails.workspaceSelectionTitle')}
        >
          {t('integrations.bitbucketDetails.workspaceSelectionDescription')}
        </DetailNotice>
      ) : (
        <>
          <WorkspaceStatusSection status={status} />
          <RefreshFeedbackNotice status={status} feedback={refreshFeedback} />
          <RepositoryCacheSection
            status={status}
            integrationId={integrationId}
            refreshing={refreshFeedback.kind === 'refreshing'}
            onRefreshRepositories={onRefreshRepositories}
          />
        </>
      )}
      {status.canManage ? (
        <IntegrationControlsSection
          status={status}
          integrationId={integrationId}
          disconnecting={disconnecting}
          onOpenConnect={onOpenConnect}
          onDisconnect={onDisconnect}
        />
      ) : (
        <DetailNotice
          tone="info"
          icon={ShieldCheck}
          title={t('integrations.bitbucketDetails.readOnlyTitle')}
        >
          {t(bitbucketReadOnlyNoticeKey(status))}
        </DetailNotice>
      )}
    </DetailScreenScrollView>
  );
}

function BitbucketDetailsSkeleton() {
  return (
    <DetailScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <Section>
        <SectionHeaderSkeleton />
        <RowGroup>
          {Array.from({ length: 5 }, (_, index) => (
            <RowSkeleton key={index} />
          ))}
        </RowGroup>
      </Section>
      <Section>
        <SectionHeaderSkeleton action />
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
      </Section>
    </DetailScreenScrollView>
  );
}

/**
 * The Bitbucket connection details surface: the organization's connection
 * method, workspace identifiers, validation timestamp, recovery guidance,
 * unexpected token permissions, repository cache and role-gated controls. The
 * presentational view is shared with the development fixture, so the design
 * gate renders every state without touching a backend.
 */
export function BitbucketIntegrationDetailsView({
  organizationId,
  load,
  refreshFeedback,
  disconnecting,
  onRetry,
  onOpenConnect,
  onRefreshRepositories,
  onDisconnect,
}: BitbucketIntegrationDetailsViewProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  let body: ReactNode = null;
  if (load.kind === 'loading') {
    body = <BitbucketDetailsSkeleton />;
  } else if (load.kind === 'error') {
    body = isPermissionDeniedError(load.error) ? (
      <PermissionDenied description={t('integrations.permissionDenied')} showBack={false} />
    ) : (
      <QueryError
        className="bg-background"
        variant={trpcErrorVariant(load.error)}
        title={t('integrations.couldNotLoad')}
        onRetry={onRetry}
        isRetrying={load.retrying}
      />
    );
  } else {
    body = (
      <ReadyDetails
        status={load.status}
        refetchError={load.refetchError}
        refreshFeedback={refreshFeedback}
        disconnecting={disconnecting}
        onOpenConnect={onOpenConnect}
        onRefreshRepositories={onRefreshRepositories}
        onDisconnect={onDisconnect}
      />
    );
  }
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('integrations.bitbucketDetails.title')}
        backFallback={connectedServicesHref(organizationId)}
      />
      {body}
      {/* The scroll body runs edge-to-edge on Android, so an opaque band over
          the gesture navigation inset keeps the system pill from striking
          through scrolled controls; the trailing scroll spacer still lets the
          last row clear the band. */}
      {insets.bottom > 0 ? (
        <View
          className="absolute inset-x-0 bottom-0 bg-background"
          style={{ height: insets.bottom }}
          pointerEvents="none"
        />
      ) : null}
    </View>
  );
}

function MissingOrganization() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('integrations.bitbucketDetails.title')}
        backFallback={PROFILE_TAB_HREF}
      />
      <EmptyState
        icon={Link2}
        title={t('integrations.bitbucketDetails.missingOrganizationTitle')}
        description={t('integrations.bitbucketDetails.missingOrganizationDescription')}
      />
    </View>
  );
}

type RefreshFailure = Readonly<{ kind: 'request'; message: string }>;

function ScopedBitbucketIntegrationDetails({
  organizationId,
}: Readonly<{ organizationId: string }>) {
  const { t } = useTranslation();
  const pushOnce = useSinglePushRoute();
  const statusQuery = useBitbucketIntegrationStatus(organizationId, true);
  const refreshMutation = useRefreshBitbucketRepositories(organizationId);
  const disconnect = useDisconnectIntegration(organizationId);
  const { confirm, dialog } = useConfirmDialog();
  const { feedback, failure, begin, clearWhere } = useSurfaceFeedback<RefreshFailure>();
  const [refreshResult, setRefreshResult] = useState<BitbucketRepositoryRefreshFailure | null>(
    null
  );
  const lastValidatedAt = statusQuery.data?.lastValidatedAt ?? null;
  const previousValidation = useRef(lastValidatedAt);

  useEffect(() => {
    if (previousValidation.current === lastValidatedAt) {
      return;
    }
    previousValidation.current = lastValidatedAt;
    setRefreshResult(null);
    clearWhere(() => true);
  }, [lastValidatedAt, clearWhere]);

  const openConnect = () => {
    pushOnce(bitbucketConnectHref(organizationId));
  };

  const refreshRepositories = (integrationId: string) => {
    setRefreshResult(null);
    clearWhere(() => true);
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    void (async () => {
      try {
        const result = await refreshMutation.mutateAsync({ integrationId });
        if (!attempt.owns()) {
          return;
        }
        const failureStatus = bitbucketRefreshFailureStatus(result.status);
        if (failureStatus === null) {
          setRefreshResult(null);
          attempt.abandon();
          announcingToast.success(t('integrations.bitbucketDetails.repositoriesRefreshed'));
          return;
        }
        setRefreshResult(failureStatus);
        attempt.abandon();
      } catch (error) {
        if (!attempt.owns()) {
          return;
        }
        attempt.fail({
          kind: 'request',
          message:
            readTrpcErrorField(error, 'message') ??
            t('integrations.bitbucketDetails.refresh.failedFallback'),
        });
      }
    })();
  };

  const requestDisconnect = (
    integrationId: string,
    method: BitbucketIntegrationStatus['method']
  ) => {
    const provider = t(providerLabelKey('bitbucket'));
    confirm({
      title: t('integrations.disconnectTitle', { provider }),
      message: t(
        method === 'oauth'
          ? 'integrations.bitbucketDetails.disconnectMessageOAuth'
          : 'integrations.bitbucketDetails.disconnectMessageToken'
      ),
      confirmLabel: t('integrations.disconnect'),
      onConfirm: () => {
        disconnect.mutate({ provider: 'bitbucket', integrationId });
      },
    });
  };

  let load: BitbucketDetailsLoadState = { kind: 'loading' };
  if (!statusQuery.isPending) {
    load =
      statusQuery.data === undefined
        ? {
            kind: 'error',
            error: statusQuery.error,
            retrying: statusQuery.isFetching,
          }
        : {
            kind: 'ready',
            status: statusQuery.data,
            refetchError: statusQuery.isRefetchError,
          };
  }

  let refreshFeedback: BitbucketRefreshFeedbackView = { kind: 'idle' };
  if (feedback.status === 'pending') {
    refreshFeedback = { kind: 'refreshing' };
  } else if (failure !== null) {
    refreshFeedback = { kind: 'failed', message: failure.message };
  } else if (refreshResult !== null) {
    refreshFeedback = { kind: 'result', status: refreshResult };
  }

  return (
    <>
      <BitbucketIntegrationDetailsView
        organizationId={organizationId}
        load={load}
        refreshFeedback={refreshFeedback}
        disconnecting={disconnect.isPending && disconnect.variables.provider === 'bitbucket'}
        onRetry={() => {
          void statusQuery.refetch();
        }}
        onOpenConnect={openConnect}
        onRefreshRepositories={refreshRepositories}
        onDisconnect={requestDisconnect}
      />
      {dialog}
    </>
  );
}

export function BitbucketIntegrationDetailsScreen({
  organizationId,
}: Readonly<{ organizationId?: string }>) {
  if (organizationId === undefined) {
    return <MissingOrganization />;
  }
  return <ScopedBitbucketIntegrationDetails organizationId={organizationId} />;
}
