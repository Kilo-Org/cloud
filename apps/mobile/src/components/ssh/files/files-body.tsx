import { FlashList } from '@shopify/flash-list';
import { type SftpEntry } from '../../../../modules/kilo-ssh/src';
import { memo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { FileRow } from '@/components/ssh/files/file-row';
import { DirectionalArrowLeft } from '@/components/ui/directional-icons';
import { ArrowUp, FolderOpen, RotateCcw } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { Skeleton } from '@/components/ui/skeleton';
import { transferErrorMessage } from '@/lib/ssh/files/error-copy';
import { type SftpBrowserPhase } from '@/lib/ssh/files/use-sftp-browser';
import { useSshSessionsRehydrated } from '@/lib/ssh/session/use-sessions';
import { type SshSession } from '@/lib/ssh/session/types';

const SKELETON_ROWS = [0, 1, 2, 3, 4];

const keyExtractor = (entry: SftpEntry): string => entry.name;

type FilesBodyProps = Readonly<{
  session: SshSession | null;
  /** The session's connection; null while the chain is not open. */
  connectionId: string | null;
  phase: SftpBrowserPhase;
  entries: readonly SftpEntry[];
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onRetry: () => void;
  onUpload: () => void;
  onOpen: (entry: SftpEntry) => void;
  onLongPress: (entry: SftpEntry) => void;
  onBackToHosts: () => void;
}>;

/** The list and the states around it: waiting, loading, empty, error, rows. */
export const FilesBody = memo(function FilesBody({
  session,
  connectionId,
  phase,
  entries,
  loading,
  refreshing,
  onRefresh,
  onRetry,
  onUpload,
  onOpen,
  onLongPress,
  onBackToHosts,
}: FilesBodyProps) {
  const { t } = useTranslation();
  const rehydrated = useSshSessionsRehydrated();
  const renderItem = useCallback(
    ({ item }: { item: SftpEntry }) => (
      <FileRow entry={item} onPress={onOpen} onLongPress={onLongPress} />
    ),
    [onOpen, onLongPress]
  );

  if (!rehydrated && session === null) {
    return (
      <View className="gap-2 px-4 pt-2">
        {SKELETON_ROWS.map(row => (
          <Skeleton key={row} className="h-16 rounded-xl" />
        ))}
      </View>
    );
  }

  if (session === null) {
    return (
      <EmptyState
        icon={FolderOpen}
        title={t('ssh.session.closedTitle')}
        description={t('ssh.session.closedDescription')}
        action={
          <StateAction
            label={t('ssh.session.backToHosts')}
            icon={DirectionalArrowLeft}
            onPress={onBackToHosts}
          />
        }
      />
    );
  }

  if (connectionId === null) {
    return session.phase.kind === 'closed' ? (
      <EmptyState
        icon={FolderOpen}
        title={t('ssh.session.closedTitle')}
        description={t('ssh.session.closedDescription')}
        action={
          <StateAction
            label={t('ssh.session.backToHosts')}
            icon={DirectionalArrowLeft}
            emphasis="quiet"
            onPress={onBackToHosts}
          />
        }
      />
    ) : (
      <EmptyState
        icon={FolderOpen}
        title={t('ssh.files.waitingTitle')}
        description={t('ssh.files.waitingDescription')}
      />
    );
  }

  if (phase.kind === 'error') {
    return (
      <EmptyState
        icon={FolderOpen}
        title={t('ssh.files.errorTitle')}
        description={transferErrorMessage(t, phase.code)}
        action={
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            emphasis="quiet"
            onPress={onRetry}
          />
        }
      />
    );
  }

  if (phase.kind === 'opening' || (loading && entries.length === 0)) {
    return (
      <View className="gap-2 px-4 pt-2">
        {SKELETON_ROWS.map(row => (
          <Skeleton key={row} className="h-16 rounded-xl" />
        ))}
      </View>
    );
  }

  if (entries.length === 0) {
    return (
      <EmptyState
        placement="top"
        icon={FolderOpen}
        title={t('ssh.files.emptyTitle')}
        description={t('ssh.files.emptyDescription')}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        action={<StateAction label={t('ssh.files.upload')} icon={ArrowUp} onPress={onUpload} />}
      />
    );
  }

  return (
    <FlashList
      data={entries}
      keyExtractor={keyExtractor}
      contentContainerClassName="gap-2 px-4 py-2"
      showsVerticalScrollIndicator={false}
      refreshing={refreshing}
      onRefresh={onRefresh}
      renderItem={renderItem}
    />
  );
});
