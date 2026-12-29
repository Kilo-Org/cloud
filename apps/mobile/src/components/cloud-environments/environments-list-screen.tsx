/* eslint-disable max-lines -- one screen keeps the repository-grouped list, its four data states and both sheets together so their shared state has one owner. */
/**
 * The Cloud Agent environments list: every environment for the caller or the
 * selected organization, grouped by repository, with each environment's live
 * build status. Writes are gated on the server's `canManage` answer, and the
 * editor itself lives in the web Cloud Agent settings surface.
 */

import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';
import { View } from 'react-native';

import { EnvironmentBuildDetail } from '@/components/agents/environment-build-detail';
import { EmptyState, StateAction } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SheetHeader } from '@/components/sheet-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { IconButton } from '@/components/ui/icon-button';
import { FolderGit2, Pencil, Plus, Server, Trash2 } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowIconAction } from '@/components/ui/row-trailing';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import {
  buildSummaryLabel,
  type EnvironmentBuildStatusRow,
} from '@/lib/cloud-environments/environment-build-copy';
import {
  environmentSettingsPath,
  groupEnvironmentsByRepository,
} from '@/lib/cloud-environments/environment-list';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { useEnvironmentsList } from '@/lib/cloud-environments/use-environments-list';
import { WEB_BASE_URL } from '@/lib/config';
import { openExternalUrl } from '@/lib/external-link';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const SKELETON_ROWS = [0, 1];

const BODY_BAND_CLASS = 'min-h-32';

type EnvironmentsListViewProps = Readonly<{
  canManage: boolean;
  environments: readonly EnvironmentSummaryRow[] | undefined;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
  buildStatusFor: (environmentId: string) => EnvironmentBuildStatusRow | undefined;
  buildStatusFailedFor: (environmentId: string) => boolean;
  onOpenBuild: (environment: EnvironmentSummaryRow) => void;
  onCreate: () => void;
  onEdit: (environment: EnvironmentSummaryRow) => void;
  onDelete: (environment: EnvironmentSummaryRow) => void;
}>;

type EnvironmentsSheet =
  | Readonly<{ kind: 'build'; environment: EnvironmentSummaryRow }>
  | Readonly<{ kind: 'editor' }>;

function EnvironmentRow({
  environment,
  buildStatus,
  buildStatusFailed,
  canManage,
  onOpenBuild,
  onEdit,
  onDelete,
}: Readonly<{
  environment: EnvironmentSummaryRow;
  buildStatus: EnvironmentBuildStatusRow | undefined;
  buildStatusFailed: boolean;
  canManage: boolean;
  onOpenBuild: () => void;
  onEdit: () => void;
  onDelete: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const buildText = buildStatusFailed
    ? t('agentChat.environment.couldNotLoadBuild')
    : buildSummaryLabel(buildStatus, t);

  return (
    <RowFrame
      icon={Server}
      title={environment.name}
      subtitle={{ text: buildText }}
      pressTarget="content"
      contentAccessibilityLabel={environment.name}
      onPress={onOpenBuild}
      trailing={
        canManage
          ? {
              kind: 'nodes',
              nodes: [
                <RowIconAction
                  key="edit"
                  label={t('cloudAgent.environments.editA11y', { name: environment.name })}
                  onPress={onEdit}
                >
                  <Pencil size={16} color={colors.mutedForeground} />
                </RowIconAction>,
                <RowIconAction
                  key="delete"
                  label={t('cloudAgent.environments.deleteA11y', { name: environment.name })}
                  onPress={onDelete}
                >
                  <Trash2 size={16} color={colors.destructive} />
                </RowIconAction>,
              ],
            }
          : undefined
      }
    />
  );
}

/**
 * The environments list surface shared by the route and the design-gate
 * fixture. The route owns the queries and sheets; this view owns the four data
 * states and the repository grouping.
 */
export function EnvironmentsListView({
  canManage,
  environments,
  isPending,
  isError,
  isFetching,
  onRetry,
  buildStatusFor,
  buildStatusFailedFor,
  onOpenBuild,
  onCreate,
  onEdit,
  onDelete,
}: EnvironmentsListViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const groups = useMemo(() => groupEnvironmentsByRepository(environments ?? []), [environments]);
  const isEmpty = !isPending && !isError && (environments?.length ?? 0) === 0;
  const wholeSurface = isEmpty || isError;

  let body = null;
  if (isPending) {
    body = (
      <RowGroup leadingTile>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle />
        ))}
      </RowGroup>
    );
  } else if (isError) {
    body = (
      <QueryError
        variant="server"
        title={t('agentChat.environment.couldNotLoadEnvironments')}
        message={t('cloudAgent.triggers.loadFailedDescription')}
        onRetry={onRetry}
        isRetrying={isFetching}
      />
    );
  } else if (isEmpty) {
    body = (
      <EmptyState
        icon={FolderGit2}
        title={t('cloudAgent.environments.emptyTitle')}
        description={t('cloudAgent.environments.emptyDescription')}
        action={
          canManage ? (
            <StateAction
              label={t('cloudAgent.environments.create')}
              icon={Plus}
              onPress={onCreate}
            />
          ) : undefined
        }
      />
    );
  } else {
    body = (
      <>
        {groups.map(group => (
          <Section key={group.key} label={group.label}>
            <RowGroup leadingTile>
              {group.environments.map(environment => (
                <EnvironmentRow
                  key={environment.id}
                  environment={environment}
                  buildStatus={buildStatusFor(environment.id)}
                  buildStatusFailed={buildStatusFailedFor(environment.id)}
                  canManage={canManage}
                  onOpenBuild={() => {
                    onOpenBuild(environment);
                  }}
                  onEdit={() => {
                    onEdit(environment);
                  }}
                  onDelete={() => {
                    onDelete(environment);
                  }}
                />
              ))}
            </RowGroup>
          </Section>
        ))}
      </>
    );
  }

  return (
    <>
      <ScreenHeader
        title={t('cloudAgent.environments.title')}
        headerRight={
          canManage ? (
            <IconButton accessibilityLabel={t('cloudAgent.environments.new')} onPress={onCreate}>
              <Plus size={20} color={colors.foreground} />
            </IconButton>
          ) : undefined
        }
      />
      {wholeSurface ? (
        body
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <Text variant="muted">{t('cloudAgent.environments.subtitle')}</Text>
          {isPending ? (
            <View className={BODY_BAND_CLASS} testID="environments-list-body">
              {body}
            </View>
          ) : (
            <View className="gap-6" testID="environments-list-body">
              {body}
            </View>
          )}
        </TabScreenScrollView>
      )}
    </>
  );
}

export function EnvironmentsListScreen({ organizationId }: Readonly<{ organizationId?: string }>) {
  const { t } = useTranslation();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  useRouteForegroundRefresh([[['cloudEnvironments']]]);
  const {
    list,
    canManage,
    buildStatusFor,
    buildStatusFailedFor,
    retryBuildStatus,
    deleteEnvironment,
  } = useEnvironmentsList(organizationId, scopeResolved);
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const [sheet, setSheet] = useState<EnvironmentsSheet | null>(null);

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.environments.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  const openEditor = () => {
    setSheet({ kind: 'editor' });
  };
  const webUrl = `${WEB_BASE_URL}${environmentSettingsPath(organizationId)}`;

  return (
    <View className="flex-1 bg-background">
      <EnvironmentsListView
        canManage={canManage}
        environments={list.data}
        isPending={list.isPending}
        isError={list.isError}
        isFetching={list.isFetching}
        onRetry={() => void list.refetch()}
        buildStatusFor={buildStatusFor}
        buildStatusFailedFor={buildStatusFailedFor}
        onOpenBuild={environment => {
          setSheet({ kind: 'build', environment });
        }}
        onCreate={openEditor}
        onEdit={() => {
          openEditor();
        }}
        onDelete={environment => {
          confirm({
            title: t('common.deleteTitle', { label: environment.name }),
            message: t('cloudAgent.environments.deleteMessage', { name: environment.name }),
            confirmLabel: t('common.delete'),
            onConfirm: () => {
              deleteEnvironment.mutate({
                environmentId: environment.id,
                ...(organizationId === undefined ? {} : { organizationId }),
              });
            },
          });
        }}
      />
      <Sheet
        visible={sheet?.kind === 'build'}
        onClose={() => {
          setSheet(null);
        }}
        onDismiss={() => {
          setSheet(null);
        }}
      >
        {sheet?.kind === 'build' ? (
          <>
            <SheetHeader
              title={sheet.environment.name}
              onCancel={() => {
                setSheet(null);
              }}
              cancelLabel={t('common.back')}
              onDone={() => {
                setSheet(null);
              }}
              topInset="never"
              underHandle
              surfaceClassName="bg-card"
            />
            <EnvironmentBuildDetail
              environment={sheet.environment}
              status={buildStatusFor(sheet.environment.id)}
              buildStatusFailed={buildStatusFailedFor(sheet.environment.id)}
              organizationId={organizationId}
              onRetryBuildStatus={retryBuildStatus}
              onBack={() => {
                setSheet(null);
              }}
              onClose={() => {
                setSheet(null);
              }}
              showHeader={false}
            />
          </>
        ) : null}
      </Sheet>
      <Sheet
        visible={sheet?.kind === 'editor'}
        onClose={() => {
          setSheet(null);
        }}
        onDismiss={() => {
          setSheet(null);
        }}
      >
        <SheetHeader
          title={t('cloudAgent.environments.webTitle')}
          variant="close"
          onDone={() => {
            setSheet(null);
          }}
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <View className="gap-3 px-4 pb-6 pt-2">
          <Text className="text-sm text-muted-foreground">
            {t('cloudAgent.environments.webDescription')}
          </Text>
          <Button
            onPress={() => {
              void openExternalUrl(webUrl, { label: t('common.manageOnWeb') });
            }}
          >
            <Text>{t('common.manageOnWeb')}</Text>
          </Button>
        </View>
      </Sheet>
      {confirmDialog}
    </View>
  );
}
