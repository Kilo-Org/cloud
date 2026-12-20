/* eslint-disable max-lines -- One organization audit screen owns its filter controls, connection rows, pagination and the per-connection member sheet. */
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { type TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { SettingsValueRow } from '@/components/organization/settings-form-sections';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SheetHeader } from '@/components/sheet-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { Check, Lock, Mail, Plug, SearchX, Users } from '@/components/ui/icons';
import { MenuSheet } from '@/components/ui/menu-sheet';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { RowIconAction } from '@/components/ui/row-trailing';
import { SEGMENTED_FRAME_HEIGHT_CLASS, SegmentedControl } from '@/components/ui/segmented-control';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { openExternalUrl } from '@/lib/external-link';
import { formatClockTime, formatDate, formatNumber } from '@/lib/format';
import {
  type McpConnectionQueryFilters,
  useApproveOrgMcpConnection,
  useOrgMcpConnections,
  useOrgMcpConnectionUsers,
} from '@/lib/hooks/use-org-mcp-guardrails-queries';
import { useOrgBoundary, useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  connectionNeedsApproval,
  type McpConnection,
  mcpGuardrailIdentity,
  type OrgMcpConnectDecision,
} from '@/lib/organization/mcp-guardrails';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { cn, parseTimestamp } from '@/lib/utils';

const CONNECTION_DATE = { year: 'numeric', month: 'short', day: 'numeric' } as const;

export type McpConnectionDecisionFilter = OrgMcpConnectDecision | 'all';
export type McpConnectionClientFilter =
  | 'all'
  | 'cli'
  | 'cloud_agent'
  | 'vscode'
  | 'jetbrains'
  | 'other';

const CLIENT_FILTERS: readonly McpConnectionClientFilter[] = [
  'all',
  'cli',
  'cloud_agent',
  'vscode',
  'jetbrains',
  'other',
];

type McpConnectionSelection = Readonly<{ identityKey: string; title: string }>;

function formatConnectionTime(value: string, locale: string): string {
  const date = parseTimestamp(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return `${formatDate(date, locale, CONNECTION_DATE)} · ${formatClockTime(date, locale)}`;
}

function decisionLabel(t: TFunction, decision: OrgMcpConnectDecision): string {
  return decision === 'allowed'
    ? t('organization.auditLog.detail.dataCollection.allowed')
    : t('organization.auditLog.detail.dataCollection.denied');
}

function clientLabel(t: TFunction, client: string): string {
  switch (client) {
    case 'cli': {
      return t('agentChat.sessionFilter.platformCli');
    }
    case 'cloud_agent': {
      return t('agentChat.instancePicker.cloudAgent');
    }
    case 'vscode': {
      return t('organizationGuardrails.mcpConnections.clientVscode');
    }
    case 'jetbrains': {
      return t('organizationGuardrails.mcpConnections.clientJetbrains');
    }
    case 'other': {
      return t('agentChat.sessionFilter.platformOther');
    }
    default: {
      return client;
    }
  }
}

function clientFilterLabel(t: TFunction, client: McpConnectionClientFilter): string {
  return client === 'all'
    ? t('organizationGuardrails.mcpConnections.allClients')
    : clientLabel(t, client);
}

export function McpConnectionFilters({
  decision,
  client,
  onDecisionChange,
  onClientChange,
}: Readonly<{
  decision: McpConnectionDecisionFilter;
  client: McpConnectionClientFilter;
  onDecisionChange: (next: McpConnectionDecisionFilter) => void;
  onClientChange: (next: McpConnectionClientFilter) => void;
}>) {
  const { t } = useTranslation();
  const [clientOpen, setClientOpen] = useState(false);
  const decisionOptions = [
    { value: 'all' as const, label: t('organizationGuardrails.mcpConnections.allResults') },
    { value: 'allowed' as const, label: t('organization.auditLog.detail.dataCollection.allowed') },
    { value: 'denied' as const, label: t('organization.auditLog.detail.dataCollection.denied') },
  ];
  return (
    <View className="gap-3">
      <SegmentedControl
        options={decisionOptions}
        value={decision}
        onChange={onDecisionChange}
        accessibilityLabel={t('organizationGuardrails.mcpConnections.filterResultLabel')}
      />
      <RowGroup>
        <SettingsValueRow
          label={t('organizationGuardrails.mcpConnections.client')}
          value={clientFilterLabel(t, client)}
          onPress={() => {
            setClientOpen(true);
          }}
        />
      </RowGroup>
      <MenuSheet
        visible={clientOpen}
        title={t('organizationGuardrails.mcpConnections.filterClientLabel')}
        options={CLIENT_FILTERS.map(value => ({
          label: clientFilterLabel(t, value),
          selected: value === client,
        }))}
        cancelLabel={t('common.cancel')}
        onSelect={index => {
          const next = CLIENT_FILTERS[index];
          if (next !== undefined) {
            onClientChange(next);
          }
          setClientOpen(false);
        }}
        onClose={() => {
          setClientOpen(false);
        }}
      />
    </View>
  );
}

export function McpConnectionRow({
  connection,
  approving,
  onOpenUsers,
  onApprove,
}: Readonly<{
  connection: McpConnection;
  approving: boolean;
  onOpenUsers: () => void;
  onApprove: () => void;
}>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const name = connection.serverName ?? mcpGuardrailIdentity(connection.target);
  const identity = mcpGuardrailIdentity(connection.target);
  const clients = connection.clients.map(client => clientLabel(t, client)).join(', ');
  const lastSeen = formatConnectionTime(connection.lastSeenAt, i18n.language);
  const needsApproval = connectionNeedsApproval(connection);
  return (
    <RowFrame
      title={name}
      subtitle={{ text: identity, face: 'mono', ellipsizeMode: 'middle' }}
      footer={
        <View className="mt-1 gap-1">
          {clients === '' ? null : (
            <Text variant="caption" numberOfLines={1}>
              {clients}
            </Text>
          )}
          <View className="flex-row flex-wrap items-center gap-2">
            <Text variant="caption">
              {t('organizationGuardrails.mcpConnections.allowedCount', {
                total: formatNumber(connection.allowedUsers, i18n.language),
              })}
            </Text>
            <Text variant="caption">
              {t('organizationGuardrails.mcpConnections.deniedCount', {
                total: formatNumber(connection.deniedUsers, i18n.language),
              })}
            </Text>
            {lastSeen === '' ? null : (
              <Text variant="caption">
                {t('organizationGuardrails.mcpConnections.lastConnected', { time: lastSeen })}
              </Text>
            )}
          </View>
        </View>
      }
      trailing={{
        kind: 'nodes',
        nodes: [
          <RowIconAction
            key="users"
            label={t('organizationGuardrails.mcpConnections.viewUsersLabel', { name })}
            onPress={onOpenUsers}
          >
            <Users size={18} color={colors.mutedForeground} />
          </RowIconAction>,
          needsApproval ? (
            <RowIconAction
              key="approve"
              label={t('organizationGuardrails.mcpConnections.approveNamed', { name })}
              onPress={onApprove}
              disabled={approving}
            >
              {approving ? (
                <ActivityIndicator size="small" color={colors.mutedForeground} />
              ) : (
                <Check size={18} color={colors.primary} />
              )}
            </RowIconAction>
          ) : null,
        ],
      }}
    />
  );
}

export function McpConnectionsEmptyState({ filtered }: Readonly<{ filtered: boolean }>) {
  const { t } = useTranslation();
  const title = filtered
    ? t('organizationGuardrails.mcpConnections.noMatchTitle')
    : t('organizationGuardrails.mcpConnections.emptyTitle');
  const description = filtered
    ? t('organizationGuardrails.mcpConnections.noMatchDescription')
    : t('organizationGuardrails.mcpConnections.emptyDescription');
  return (
    <EmptyState
      icon={filtered ? SearchX : Plug}
      title={title}
      description={description}
      align="start"
      placement="top"
      inset="none"
    />
  );
}

function McpConnectionUsersSheet({
  visible,
  organizationId,
  selection,
  filters,
  onClose,
}: Readonly<{
  visible: boolean;
  organizationId: string;
  selection: McpConnectionSelection | null;
  filters: McpConnectionQueryFilters;
  onClose: () => void;
}>) {
  const { t, i18n } = useTranslation();
  const insets = useSafeAreaInsets();
  const query = useOrgMcpConnectionUsers({
    organizationId,
    identityKey: selection?.identityKey ?? null,
    filters,
    enabled: visible && selection != null,
  });
  const users = query.data?.users ?? [];
  const renderSheetContent = () => {
    if (query.isPending) {
      return (
        <>
          <Skeleton className="h-4 w-56 max-w-full rounded bg-muted-soft" />
          <RowGroup>
            <RowSkeleton lines={3} />
            <RowSkeleton lines={3} />
            <RowSkeleton lines={3} />
          </RowGroup>
        </>
      );
    }
    if (query.isError && query.data == null) {
      return (
        <QueryError
          compact
          placement="top"
          inset="none"
          message={t('organizationGuardrails.mcpConnections.usersLoadError')}
          onRetry={() => void query.refetch()}
          isRetrying={query.isFetching}
        />
      );
    }
    if (users.length === 0) {
      return (
        <EmptyState
          icon={Users}
          title={t('organizationGuardrails.mcpConnections.usersEmptyTitle')}
          description={t('organizationGuardrails.mcpConnections.usersEmptyDescription')}
          align="start"
          placement="top"
          inset="none"
        />
      );
    }
    return (
      <RowGroup>
        {users.map(user => {
          const lastSeen = formatConnectionTime(user.lastSeenAt, i18n.language);
          return (
            <RowFrame
              key={`${user.userId}:${user.client}:${user.decision}`}
              title={user.name ?? t('organizationGuardrails.mcpConnections.unknownUser')}
              subtitle={user.email ? { text: user.email, ellipsizeMode: 'middle' } : undefined}
              footer={
                <View className="mt-1 flex-row flex-wrap items-center gap-2">
                  <Text variant="caption">{clientLabel(t, user.client)}</Text>
                  <Text
                    variant="caption"
                    className={user.decision === 'denied' ? 'text-destructive' : undefined}
                  >
                    {decisionLabel(t, user.decision)}
                  </Text>
                  <Text variant="caption">
                    {t('organizationGuardrails.mcpConnections.connectsCount', {
                      total: formatNumber(user.connects, i18n.language),
                    })}
                  </Text>
                  {lastSeen === '' ? null : <Text variant="caption">{lastSeen}</Text>}
                </View>
              }
            />
          );
        })}
      </RowGroup>
    );
  };
  return (
    <Sheet visible={visible && selection != null} onClose={onClose}>
      <View
        accessibilityViewIsModal
        style={insets.bottom > 0 ? { paddingBottom: insets.bottom } : undefined}
      >
        <SheetHeader
          title={selection?.title ?? ''}
          variant="close"
          onDone={onClose}
          topInset="never"
          underHandle
        />
        <ScrollView
          className="max-h-96"
          contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
          showsVerticalScrollIndicator={false}
        >
          <Text variant="muted">
            {t('organizationGuardrails.mcpConnections.usersSheetDescription')}
          </Text>
          {renderSheetContent()}
        </ScrollView>
      </View>
    </Sheet>
  );
}

function McpConnectionsSkeleton() {
  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <Skeleton className="h-4 w-56 max-w-full rounded bg-muted-soft" />
      <View className="gap-3">
        <Skeleton className={cn(SEGMENTED_FRAME_HEIGHT_CLASS, 'w-full rounded-lg bg-muted-soft')} />
        <RowGroup>
          <RowSkeleton />
        </RowGroup>
      </View>
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <RowGroup>
          <RowSkeleton lines={3} />
          <RowSkeleton lines={3} />
          <RowSkeleton lines={3} />
        </RowGroup>
      </View>
    </TabScreenScrollView>
  );
}

/**
 * The organization's MCP connection audit: paginated connections filtered by
 * decision and client, a per-server member breakdown sheet, and one-tap
 * approval of denied servers that are not yet on the allow list.
 */
export function OrganizationMcpConnectionsScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);
  const allowed = canManageOrganization(role);
  const guardrailsAvailable = membership.data?.settings.kilo_encrypt === true;
  const [decision, setDecision] = useState<McpConnectionDecisionFilter>('all');
  const [client, setClient] = useState<McpConnectionClientFilter>('all');
  const [selected, setSelected] = useState<McpConnectionSelection | null>(null);
  const [sheetVisible, setSheetVisible] = useState(false);
  const filters: McpConnectionQueryFilters = {
    ...(decision === 'all' ? {} : { decision }),
    ...(client === 'all' ? {} : { client }),
  };
  const { query, connections, hasMore } = useOrgMcpConnections(
    organizationId,
    filters,
    allowed && guardrailsAvailable
  );
  const approve = useApproveOrgMcpConnection(organizationId);
  const approvingKey = approve.isPending ? approve.variables.identityKey : null;
  const title = t('organizationGuardrails.mcpConnections.title');

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={title}
        reserveSubtitle={isResolving}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }
  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organizationGuardrails.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }
  if (membership.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        {membership.isError ? (
          <QueryError
            className="bg-background"
            message={t('organizationGuardrails.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        ) : (
          <McpConnectionsSkeleton />
        )}
      </View>
    );
  }
  if (!guardrailsAvailable) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <EmptyState
          className="bg-background"
          icon={Lock}
          title={t('organizationGuardrails.unavailableTitle')}
          description={t('organizationGuardrails.unavailable')}
          action={
            <StateAction
              label={t('organizationGuardrails.contactSupport')}
              icon={Mail}
              onPress={() => {
                void openExternalUrl(`mailto:${SUPPORT_EMAIL}`, {
                  label: t('organizationGuardrails.contactSupport'),
                });
              }}
            />
          }
        />
      </View>
    );
  }

  const filtered = decision !== 'all' || client !== 'all';
  const renderPagination = () => {
    if (query.isFetchNextPageError) {
      return (
        <QueryError
          compact
          placement="top"
          inset="none"
          message={t('organizationGuardrails.mcpConnections.loadError')}
          onRetry={() => void query.fetchNextPage()}
          isRetrying={query.isFetchingNextPage}
        />
      );
    }
    if (hasMore) {
      return (
        <Button
          variant="outline"
          size="sm"
          loading={query.isFetchingNextPage}
          disabled={query.isFetchingNextPage}
          onPress={() => void query.fetchNextPage()}
        >
          <Text>{t('common.loadMore')}</Text>
        </Button>
      );
    }
    return null;
  };
  const renderBody = () => {
    if (query.isPending && connections.length === 0) {
      return <McpConnectionsSkeleton />;
    }
    if (query.isError && connections.length === 0) {
      return (
        <QueryError
          className="bg-background"
          message={t('organizationGuardrails.mcpConnections.loadError')}
          onRetry={() => void query.refetch()}
          isRetrying={query.isFetching}
        />
      );
    }
    return (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">{t('organizationGuardrails.mcpConnections.intro')}</Text>
        <McpConnectionFilters
          decision={decision}
          client={client}
          onDecisionChange={setDecision}
          onClientChange={setClient}
        />
        {connections.length === 0 ? (
          <McpConnectionsEmptyState filtered={filtered} />
        ) : (
          <Section label={t('organizationGuardrails.mcpConnections.listTitle')}>
            <RowGroup>
              {connections.map(connection => (
                <McpConnectionRow
                  key={connection.identityKey}
                  connection={connection}
                  approving={approvingKey === connection.identityKey}
                  onOpenUsers={() => {
                    setSelected({
                      identityKey: connection.identityKey,
                      title: connection.serverName ?? mcpGuardrailIdentity(connection.target),
                    });
                    setSheetVisible(true);
                  }}
                  onApprove={() => {
                    approve.mutate({ organizationId, identityKey: connection.identityKey });
                  }}
                />
              ))}
            </RowGroup>
            {renderPagination()}
          </Section>
        )}
      </TabScreenScrollView>
    );
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        subtitle={org.organizationName}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      {renderBody()}
      <McpConnectionUsersSheet
        visible={sheetVisible}
        organizationId={organizationId}
        selection={selected}
        filters={filters}
        onClose={() => {
          setSheetVisible(false);
        }}
      />
    </View>
  );
}
