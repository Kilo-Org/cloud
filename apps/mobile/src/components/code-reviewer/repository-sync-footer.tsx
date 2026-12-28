import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { LINE_ACTION_BOX_CLASS, LINE_ACTION_HIT_SLOP } from '@/lib/a11y/tap-target';
import { type ManageRepositoryAccess } from '@/lib/hooks/use-manage-repository-access';
import { useNowTicker } from '@/lib/hooks/use-now-ticker';
import { cn, parseTimestamp, timeAgo } from '@/lib/utils';

/**
 * The relative sync time owns the clock subscription so idle ticks re-render
 * only this label, never the repository screen or its virtualized rows.
 */
function SyncedAtLabel({ syncedAt }: Readonly<{ syncedAt: string }>) {
  const { t } = useTranslation();
  // The label is relative, so it must be derived from a clock the render
  // traces: a live `Date.now()` read inside render is memoized with unchanged
  // props and the on-screen text freezes at its first value.
  const now = useNowTicker(10_000);
  return (
    <Text variant="muted" className="shrink text-xs">
      {t('securityAgent.dashboard.lastSynced', {
        time: timeAgo(parseTimestamp(syncedAt), undefined, now),
      })}
    </Text>
  );
}

/**
 * What a non-empty repository list offers below its rows: how old the shown
 * snapshot is with the re-read that renews it, and — where the provider has
 * such a page — the settings page that widens the integration's access.
 *
 * The re-read is a text action on the sync line it renews, not a second
 * full-width control: refresh and last-synced answer the same question, and
 * two identical outlined buttons left neither of them reading as the action
 * worth taking. The page that widens access is the primary action and stands a
 * section away from the sync line. A short or stale list is exactly the state
 * where these matter, so they cannot live in the empty state alone.
 */
export function RepositorySyncFooter({
  syncedAt,
  refreshing,
  onRefresh,
  manageAccess,
  className,
}: Readonly<{
  syncedAt: string | null;
  refreshing: boolean;
  onRefresh: () => void;
  manageAccess?: ManageRepositoryAccess | undefined;
  /** The top gap of the block, which follows a list or a status line. */
  className?: string | undefined;
}>) {
  const { t } = useTranslation();
  return (
    <View className={cn('gap-6', className)}>
      <View
        className={cn('flex-row items-center gap-3', syncedAt ? 'justify-between' : 'justify-end')}
      >
        {syncedAt && <SyncedAtLabel syncedAt={syncedAt} />}
        <Button
          variant="link"
          size="sm"
          // The line's action keeps a 28dp box instead of `sm`'s 36dp frame: its
          // layout height is cancelled so the line keeps the 7dp rhythm it has
          // under the count, and a 36dp frame would then reach past that gap
          // into the count itself. The 44dp reach comes from the box plus its
          // slop, and the minimum width keeps a short label from shrinking the
          // target in another language.
          className={cn(LINE_ACTION_BOX_CLASS, 'min-w-10 px-0')}
          hitSlop={LINE_ACTION_HIT_SLOP}
          loading={refreshing}
          disabled={refreshing}
          onPress={onRefresh}
        >
          <Text>{t('common.refresh')}</Text>
        </Button>
      </View>
      {manageAccess && (
        <Button
          loading={manageAccess.pending}
          disabled={manageAccess.pending}
          onPress={manageAccess.handlePress}
        >
          <Text>{t('codeReviewer.repos.manageAccess')}</Text>
        </Button>
      )}
    </View>
  );
}
