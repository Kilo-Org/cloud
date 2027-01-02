import { FlashList } from '@shopify/flash-list';
import { memo, type ReactNode, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { SshStorageError } from '@/components/ssh/ssh-storage-error';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { IconButton } from '@/components/ui/icon-button';
import { KeyRound, Trash2 } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatDate } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useDetailScreenBottomPadding, useSideInsetStyle } from '@/lib/screen-insets';
import { hostPatternDisplay } from '@/lib/ssh/known-host-pattern';
import { type SshKnownHost } from '@/lib/ssh/known-hosts';
import { SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';
import { useSshKnownHostMutations, useSshKnownHosts } from '@/lib/ssh/use-ssh';
import { parseTimestamp } from '@/lib/utils';

const SKELETON_ROWS = [0, 1, 2];

function keyExtractor(entry: SshKnownHost | undefined, index: number): string {
  return entry?.id ?? String(index);
}

type KnownHostRowProps = Readonly<{
  entry: SshKnownHost;
  disabled: boolean;
  onDelete: (entry: SshKnownHost) => void;
}>;

const KnownHostRow = memo(function KnownHostRow({ entry, disabled, onDelete }: KnownHostRowProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const addedAt = parseTimestamp(entry.addedAt);
  const added =
    addedAt instanceof Date && !Number.isFinite(addedAt.getTime())
      ? ''
      : formatDate(addedAt, i18n.language);

  return (
    <Card padding="none">
      <View className="flex-row items-center gap-3 px-4 py-3">
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
            {hostPatternDisplay(entry.hostPattern)}
          </Text>
          <Text variant="mono" className="mt-0.5 text-xs text-muted-foreground" numberOfLines={1}>
            {entry.fingerprintSha256}
          </Text>
          <View className="mt-0.5 flex-row items-center gap-1.5">
            <Text className="text-xs text-muted-foreground">{entry.keyAlgorithm}</Text>
            <Text className="text-xs text-muted-foreground">·</Text>
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {t('ssh.knownHosts.firstTrustedOn', { date: added })}
            </Text>
          </View>
        </View>
        <IconButton
          accessibilityLabel={t('ssh.knownHosts.deleteLabel', { pattern: entry.hostPattern })}
          disabled={disabled}
          onPress={() => {
            onDelete(entry);
          }}
        >
          <Trash2 size={16} color={colors.mutedForeground} />
        </IconButton>
      </View>
    </Card>
  );
});

/** The host keys the app trusts: what it will accept, and how to forget one. */
export function SshKnownHostsScreen() {
  const { t } = useTranslation();
  const knownHosts = useSshKnownHosts();
  const { remove } = useSshKnownHostMutations();
  const removeMutate = remove.mutate;
  const { confirm, dialog } = useConfirmDialog();
  const bottomClearance = useDetailScreenBottomPadding();
  const sideInsetStyle = useSideInsetStyle();

  const confirmDelete = useCallback(
    (entry: SshKnownHost) => {
      confirm({
        title: t('ssh.knownHosts.deleteTitle', { pattern: entry.hostPattern }),
        message: t('ssh.knownHosts.deleteMessage'),
        confirmLabel: t('common.remove'),
        onConfirm: () => {
          removeMutate(entry.id, {
            onError: () => {
              toast.error(t('ssh.knownHosts.deleteFailed'));
            },
          });
        },
      });
    },
    [confirm, t, removeMutate]
  );

  const renderItem = useCallback(
    ({ item }: { item: SshKnownHost | undefined }) => {
      if (!item) {
        return null;
      }
      return (
        <View className="px-4 pb-2">
          <KnownHostRow entry={item} disabled={remove.isPending} onDelete={confirmDelete} />
        </View>
      );
    },
    [confirmDelete, remove.isPending]
  );

  const contentContainerStyle = useMemo(
    () => ({ paddingTop: 14, paddingBottom: bottomClearance }),
    [bottomClearance]
  );

  let body: ReactNode = null;
  if (knownHosts.isPending) {
    body = (
      <View className="gap-2 px-4 pt-4">
        {SKELETON_ROWS.map(row => (
          <Skeleton key={row} className="h-24 rounded-lg" />
        ))}
      </View>
    );
  } else if (knownHosts.isError) {
    body = (
      <SshStorageError
        error={knownHosts.error}
        onRetry={() => void knownHosts.refetch()}
        isRetrying={knownHosts.isFetching}
      />
    );
  } else if (knownHosts.data.length === 0) {
    body = (
      <EmptyState
        icon={KeyRound}
        title={t('ssh.knownHosts.emptyTitle')}
        description={t('ssh.knownHosts.emptyDescription')}
      />
    );
  } else {
    body = (
      // FlashList cannot take className, so the side insets wrap the list and
      // the gutter, top pad and bottom clearance live in its content style.
      <View className="flex-1" style={sideInsetStyle}>
        <FlashList
          data={knownHosts.data}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          contentContainerStyle={contentContainerStyle}
          showsVerticalScrollIndicator={false}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('ssh.knownHosts.title')} backFallback={SSH_HOSTS_ROUTE} />
      {body}
      {dialog}
    </View>
  );
}
