import { useState } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Wrench } from '@/components/ui/icons';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { isBuildActive } from '@/lib/cloud-environments/environment-build-copy';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useTRPC } from '@/lib/trpc';

import { EnvironmentBuildDetail } from './environment-build-detail';

const BUILD_POLL_MS = 3_000;

type EnvironmentBuildRecoverySheetProps = {
  visible: boolean;
  onClose: () => void;
  environmentId: string;
  organizationId: string | undefined;
};

/**
 * The environment's snapshot build after a session failed to start at that
 * step: the live state, its log, and the manager-only rebuild or cancel
 * control. It polls while a build is active and stops once the build settles.
 */
export function EnvironmentBuildRecoverySheet({
  visible,
  onClose,
  environmentId,
  organizationId,
}: Readonly<EnvironmentBuildRecoverySheetProps>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const insets = useSafeAreaInsets();
  const scope = organizationId ? { organizationId } : {};
  const statusQuery = useQuery(
    trpc.cloudEnvironments.buildStatus.queryOptions(
      { environmentId, ...scope },
      {
        enabled: visible,
        refetchInterval: query =>
          isBuildActive(query.state.data?.activeBuild) ? BUILD_POLL_MS : false,
      }
    )
  );
  return (
    <Sheet visible={visible} onClose={onClose}>
      <View style={{ paddingBottom: insets.bottom }}>
        <SheetHeader
          title={t('agentChat.environment.buildTitle')}
          onDone={onClose}
          variant="close"
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <EnvironmentBuildDetail
          environment={{ id: environmentId, name: t('agentChat.environment.buildTitle') }}
          status={statusQuery.data}
          buildStatusFailed={statusQuery.isError}
          organizationId={organizationId}
          description={t('agentChat.environment.recoveryHint')}
          onRetryBuildStatus={() => {
            void statusQuery.refetch();
          }}
          onBack={onClose}
          onClose={onClose}
          showHeader={false}
        />
      </View>
    </Sheet>
  );
}

type EnvironmentBuildRecoveryActionProps = {
  environmentId: string;
  organizationId: string | undefined;
};

/**
 * The recovery action offered after a session failed to start at the
 * environment snapshot step. Pressing it opens that environment's build.
 */
export function EnvironmentBuildRecoveryAction({
  environmentId,
  organizationId,
}: Readonly<EnvironmentBuildRecoveryActionProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        accessibilityLabel={t('agentChat.environment.viewBuild')}
        accessibilityHint={t('agentChat.environment.recoveryHint')}
        onPress={() => {
          setOpen(true);
        }}
      >
        <Wrench size={16} color={colors.foreground} />
        <Text>{t('agentChat.environment.viewBuild')}</Text>
      </Button>
      <EnvironmentBuildRecoverySheet
        visible={open}
        onClose={() => {
          setOpen(false);
        }}
        environmentId={environmentId}
        organizationId={organizationId}
      />
    </>
  );
}
