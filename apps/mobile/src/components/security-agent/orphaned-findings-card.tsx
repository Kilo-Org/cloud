import { memo, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { ShieldAlert } from '@/components/ui/icons';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useKeyedSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import {
  useDeleteFindingsByRepository,
  useOrphanedRepositories,
} from '@/lib/hooks/use-security-orphaned-findings';
import { i18n } from '@/i18n';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

/**
 * The adapter's failure type. A refused delete is never filed: the mutation
 * hook's toast owns the copy and the row renders only its pending phase, so the
 * admission is released instead of settled.
 */
type DeleteRepositoryFailure = { readonly kind: 'delete-failed' };

type OrphanedRepository = { readonly repoFullName: string; readonly findingCount: number };

/** How many orphaned repositories mount at once; more load on demand. */
export const ORPHANED_REPOSITORIES_PAGE_SIZE = 20;

const OrphanedRepositoryRow = memo(function OrphanedRepositoryRow({
  repository,
  index,
  busy,
  canManage,
  onRemove,
}: Readonly<{
  repository: OrphanedRepository;
  index: number;
  busy: boolean;
  canManage: boolean;
  onRemove: (repository: OrphanedRepository) => void;
}>) {
  const { t } = useTranslation();
  return (
    <View
      className={cn(
        'flex-row items-center gap-3',
        index > 0 && 'border-t-[0.5px] border-hair-soft pt-2'
      )}
    >
      <View className="min-w-0 flex-1 py-1">
        <Text className="text-sm" numberOfLines={1}>
          {repository.repoFullName}
        </Text>
        <Text variant="muted" className="mt-0.5 text-xs">
          {t('securityAgent.orphanedFindings.count', {
            count: formatNumber(repository.findingCount, i18n.language),
          })}
        </Text>
      </View>
      {/* The row's clear is the shared trailing action cell, the way every
          other row offers a text action: 11pt mono in the accent, on the
          platform's own target, so it reads as the control it is instead of
          underlined muted text. */}
      {renderRowTrailing({
        kind: 'action',
        label: t('prReview.floatingActions.clear'),
        onPress: () => {
          onRemove(repository);
        },
        disabled: !canManage || busy,
        accessibilityLabel: t('securityAgent.orphanedFindings.clearLabel', {
          repository: repository.repoFullName,
        }),
        accessibilityState: { disabled: !canManage || busy, busy },
      })}
    </View>
  );
});

/**
 * Findings that belong to repositories the integration no longer exposes
 * (the web config page's ClearFindingsCard). They stay countable in dashboards
 * and reports until they are deleted, so the card names each repository with
 * what deleting it removes, and asks once before doing so.
 *
 * Nothing renders while the read is loading, failed or empty: a destructive
 * control is not something to offer on a guess, and the list only appears when
 * there is orphaned data to act on.
 */
export const OrphanedFindingsCard = memo(function OrphanedFindingsCard({
  scope,
  canManage,
}: Readonly<{ scope: string; canManage: boolean }>) {
  return <OrphanedFindingsContent key={scope} scope={scope} canManage={canManage} />;
});

function OrphanedFindingsContent({
  scope,
  canManage,
}: Readonly<{ scope: string; canManage: boolean }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const orphans = useOrphanedRepositories(scope);
  const { mutateAsync: deleteRepositoryFindings } = useDeleteFindingsByRepository(scope);
  const { confirm, dialog } = useConfirmDialog();
  // One admission per repository: two repositories can delete at once, and a
  // row is busy while its own delete is in flight.
  const { snapshot, begin } = useKeyedSurfaceFeedback<string, DeleteRepositoryFailure>();
  const [visibleCount, setVisibleCount] = useState(ORPHANED_REPOSITORIES_PAGE_SIZE);

  const confirmRemove = useCallback(
    (repository: OrphanedRepository) => {
      confirm({
        title: t('securityAgent.orphanedFindings.confirmTitle'),
        message: t('securityAgent.orphanedFindings.confirmMessage', {
          repository: repository.repoFullName,
        }),
        confirmLabel: t('securityAgent.orphanedFindings.confirmAction'),
        onConfirm: () => {
          const attempt = begin(repository.repoFullName);
          if (attempt === null) {
            return;
          }
          void (async () => {
            try {
              await deleteRepositoryFindings(repository.repoFullName);
            } catch {
              // The mutation hook's toast names the failure.
            }
            // The refetch dropping the row is the delete's own new state, and a
            // refusal has no copy on the row: either way the row goes live again
            // with nothing left in the store.
            attempt.abandon();
          })();
        },
      });
    },
    [begin, confirm, deleteRepositoryFindings, t]
  );

  const showMore = useCallback(() => {
    setVisibleCount(count => count + ORPHANED_REPOSITORIES_PAGE_SIZE);
  }, []);

  if (!orphans.data || orphans.data.length === 0) {
    return null;
  }

  const visible = orphans.data.slice(0, visibleCount);
  const hasMore = visible.length < orphans.data.length;

  return (
    <>
      <View className="gap-3 rounded-xl bg-warn-tile-bg p-4">
        <View className="flex-row items-center gap-2">
          <ShieldAlert size={16} color={colors.foreground} />
          <Text className="flex-1 text-sm font-medium">
            {t('securityAgent.orphanedFindings.title')}
          </Text>
        </View>
        <Text variant="muted" className="text-xs">
          {t('securityAgent.orphanedFindings.description')}
        </Text>
        {visible.map((repository, index) => {
          const busy = snapshot.states.get(repository.repoFullName)?.status === 'pending';
          return (
            <OrphanedRepositoryRow
              key={repository.repoFullName}
              repository={repository}
              index={index}
              busy={busy}
              canManage={canManage}
              onRemove={confirmRemove}
            />
          );
        })}
        {hasMore && (
          <View className="items-center">
            <Button
              variant="outline"
              size="sm"
              onPress={showMore}
              accessibilityLabel={t('common.loadMore')}
            >
              <Text>{t('common.loadMore')}</Text>
            </Button>
          </View>
        )}
      </View>
      {dialog}
    </>
  );
}
