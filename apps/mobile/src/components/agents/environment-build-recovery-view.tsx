import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useQuery } from '@tanstack/react-query';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Wrench } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { isBuildActive } from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentRepositoryInput } from '@/lib/cloud-environments/environment-selection';
import { useTRPC } from '@/lib/trpc';

import { EnvironmentBuildDetail } from './environment-build-detail';

/** Never fetched: the repository filter resolves before the environment list runs. */
const NO_REPOSITORY = { platform: 'github', fullName: '' } as const;

/** While a build runs, its stage changes without a person asking. */
const BUILD_POLL_MS = 3_000;

type EnvironmentBuildRecoveryViewProps = {
  environmentId: string;
  organizationId: string | undefined;
  repository: EnvironmentRepositoryInput | null;
  onBack: () => void;
  onClose: () => void;
};

/**
 * The environment build behind a failed session start, opened inside the
 * session context sheet. Resolves the environment through `cloudEnvironments.list`
 * and hands its build to the shared `EnvironmentBuildDetail`, with loading,
 * empty, error and happy states of its own.
 */
export function EnvironmentBuildRecoveryView({
  environmentId,
  organizationId,
  repository,
  onBack,
  onClose,
}: Readonly<EnvironmentBuildRecoveryViewProps>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const scope = organizationId ? { organizationId } : {};
  const listQuery = useQuery(
    trpc.cloudEnvironments.list.queryOptions(
      { repository: repository ?? NO_REPOSITORY, ...scope },
      { enabled: repository !== null, retry: false }
    )
  );
  const environment = listQuery.data?.find(row => row.id === environmentId);
  const statusQuery = useQuery(
    trpc.cloudEnvironments.buildStatus.queryOptions(
      { environmentId, ...scope },
      {
        enabled: environment !== undefined,
        retry: false,
        refetchInterval: query =>
          isBuildActive(query.state.data?.activeBuild) ? BUILD_POLL_MS : false,
      }
    )
  );

  if (environment !== undefined) {
    return (
      <EnvironmentBuildDetail
        environment={environment}
        status={statusQuery.data}
        buildStatusFailed={statusQuery.isError}
        organizationId={organizationId}
        onRetryBuildStatus={() => {
          void statusQuery.refetch();
        }}
        onBack={onBack}
        onClose={onClose}
      />
    );
  }

  const listLoading = repository !== null && listQuery.isPending;
  let listBody = null;
  if (listLoading) {
    listBody = (
      <View className="gap-3 px-4 pb-4 pt-2">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-56" />
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-9 w-full" />
      </View>
    );
  } else if (listQuery.isError) {
    listBody = (
      <QueryError
        title={t('agentChat.environment.couldNotLoadEnvironments')}
        message={t('agentChat.environment.couldNotLoadEnvironmentsDetail')}
        onRetry={() => {
          void listQuery.refetch();
        }}
        isRetrying={listQuery.isFetching}
      />
    );
  } else {
    listBody = (
      <EmptyState
        icon={Wrench}
        title={t('agentChat.environment.environmentNotFoundTitle')}
        description={t('agentChat.environment.environmentNotFoundDetail')}
      />
    );
  }
  return (
    <View className="flex-1">
      <SheetHeader
        title={t('agentChat.environment.environmentBuildTitle')}
        onCancel={onBack}
        cancelLabel={t('common.back')}
        onDone={onClose}
        topInset="ios-page-sheet"
      />
      {listBody}
    </View>
  );
}
