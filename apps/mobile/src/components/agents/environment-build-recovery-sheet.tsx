import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { Sheet } from '@/components/ui/sheet';
import { isBuildActive } from '@/lib/cloud-environments/environment-build-copy';
import { useTRPC } from '@/lib/trpc';

import { EnvironmentBuildDetail } from './environment-build-detail';

const BUILD_POLL_MS = 3_000;

type EnvironmentBuildRecoverySheetProps = {
  visible: boolean;
  environmentId: string;
  organizationId: string | undefined;
  onClose: () => void;
  onDismiss: () => void;
};

/**
 * The environment build recovery sheet: the session's sandbox section opens it
 * when a failed start stopped at the environment snapshot. It reads the live
 * build status and reuses the environment sheet's build detail, so manager-only
 * build, log, and cancel actions stay owned by that detail.
 */
export function EnvironmentBuildRecoverySheet({
  visible,
  environmentId,
  organizationId,
  onClose,
  onDismiss,
}: Readonly<EnvironmentBuildRecoverySheetProps>) {
  const insets = useSafeAreaInsets();
  return (
    <Sheet visible={visible} onClose={onClose} onDismiss={onDismiss}>
      {visible ? (
        <View style={{ paddingBottom: insets.bottom }}>
          <EnvironmentBuildRecoverySheetBody
            environmentId={environmentId}
            organizationId={organizationId}
            onClose={onClose}
          />
        </View>
      ) : null}
    </Sheet>
  );
}

function EnvironmentBuildRecoverySheetBody({
  environmentId,
  organizationId,
  onClose,
}: Readonly<{
  environmentId: string;
  organizationId: string | undefined;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const scope = organizationId ? { organizationId } : {};
  const statusQuery = useQuery(
    trpc.cloudEnvironments.buildStatus.queryOptions(
      { environmentId, ...scope },
      {
        retry: false,
        staleTime: 0,
        refetchInterval: query =>
          isBuildActive(query.state.data?.activeBuild) ? BUILD_POLL_MS : false,
      }
    )
  );
  return (
    <>
      <SheetHeader
        title={t('agentChat.environment.environmentBuildTitle')}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <EnvironmentBuildDetail
        environment={{
          id: environmentId,
          name: t('agentChat.environment.environmentBuildTitle'),
        }}
        status={statusQuery.data}
        buildStatusFailed={statusQuery.isError}
        organizationId={organizationId}
        onRetryBuildStatus={() => {
          void statusQuery.refetch();
        }}
        onClose={onClose}
        description={t('agentChat.environment.environmentBuildDescription')}
        showHeader={false}
      />
    </>
  );
}
