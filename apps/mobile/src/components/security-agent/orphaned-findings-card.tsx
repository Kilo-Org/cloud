import { FlashList } from '@shopify/flash-list';
import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { useLatestRef } from '@/components/agents/use-latest-ref';
import { useConfirmDialog } from '@/components/ui/dialog';
import { ShieldAlert } from '@/components/ui/icons';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useKeyedSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import {
  type OrphanedRepository,
  useDeleteFindingsByRepository,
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

/** Orphaned-repository lists up to this length stay in a natural-height card. */
const INLINE_ORPHANED_REPOSITORY_LIMIT = 8;
// Each row carries two text lines and the trailing action's target. Sizing the
// viewport at a fixed number of rows keeps a large list within the card instead
// of pushing the repository picker below it.
const ORPHANED_REPOSITORY_ROW_HEIGHT = 52;
const ORPHANED_REPOSITORY_VISIBLE_ROWS = 6;

const orphanedListStyle = {
  flex: 0,
  height: ORPHANED_REPOSITORY_ROW_HEIGHT * ORPHANED_REPOSITORY_VISIBLE_ROWS,
} satisfies ViewStyle;

type OrphanedRepositoryRenderInfo = {
  item: OrphanedRepository | undefined;
  index: number;
};

/** Keys stay unique even when FlashList asks about a stale index. */
function orphanedRepositoryKey(repository: OrphanedRepository | undefined, index = -1): string {
  return repository?.repoFullName ?? `missing-orphaned-repository:${String(index)}`;
}

function orphanedRepositoryItemType(): string {
  return 'orphaned-repository';
}

const OrphanedRepositoryRow = memo(function OrphanedRepositoryRow({
  repository,
  showSeparator,
  canManage,
  busy,
  onClear,
}: Readonly<{
  repository: OrphanedRepository;
  showSeparator: boolean;
  canManage: boolean;
  busy: boolean;
  onClear: (repository: OrphanedRepository) => void;
}>) {
  const { t } = useTranslation();

  return (
    <View
      className={cn(
        'flex-row items-center gap-3',
        showSeparator && 'border-t-[0.5px] border-hair-soft pt-2'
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
      {/* The row's clear is the shared trailing action cell, the way
          every other row offers a text action: 11pt mono in the accent,
          on the platform's own target, so it reads as the control it is
          instead of underlined muted text. */}
      {renderRowTrailing({
        kind: 'action',
        label: t('prReview.floatingActions.clear'),
        onPress: () => {
          onClear(repository);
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
const OrphanedFindingsCardComponent = memo(function OrphanedFindingsCard({
  scope,
  canManage,
  orphanedRepositories,
}: Readonly<{
  scope: string;
  canManage: boolean;
  orphanedRepositories: readonly OrphanedRepository[] | undefined;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const removeFindings = useDeleteFindingsByRepository(scope);
  const removeFindingsRef = useLatestRef(removeFindings);
  const { confirm, dialog } = useConfirmDialog();
  const confirmRef = useLatestRef(confirm);
  const tRef = useLatestRef(t);
  // One admission per repository: two repositories can delete at once, and a
  // row is busy while its own delete is in flight.
  const removals = useKeyedSurfaceFeedback<string, DeleteRepositoryFailure>();
  const { begin } = removals;
  const states = removals.snapshot.states;

  const confirmRemove = useCallback(
    (repository: OrphanedRepository) => {
      confirmRef.current({
        title: tRef.current('securityAgent.orphanedFindings.confirmTitle'),
        message: tRef.current('securityAgent.orphanedFindings.confirmMessage', {
          repository: repository.repoFullName,
        }),
        confirmLabel: tRef.current('securityAgent.orphanedFindings.confirmAction'),
        onConfirm: () => {
          const attempt = begin(repository.repoFullName);
          if (attempt === null) {
            return;
          }
          void (async () => {
            try {
              await removeFindingsRef.current.mutateAsync(repository.repoFullName);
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
    [begin, confirmRef, removeFindingsRef, tRef]
  );

  const extraData = useMemo(() => ({ canManage, states }), [canManage, states]);

  const renderItem = useCallback(
    ({ item, index }: OrphanedRepositoryRenderInfo) => {
      // FlashList can call renderItem with a stale index past the end of the
      // rows when the list shrinks after a delete.
      if (item === undefined) {
        return null;
      }
      return (
        <OrphanedRepositoryRow
          repository={item}
          showSeparator={index > 0}
          canManage={canManage}
          busy={states.get(item.repoFullName)?.status === 'pending'}
          onClear={confirmRemove}
        />
      );
    },
    [canManage, states, confirmRemove]
  );

  if (!orphanedRepositories || orphanedRepositories.length === 0) {
    return null;
  }

  const isInline = orphanedRepositories.length <= INLINE_ORPHANED_REPOSITORY_LIMIT;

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
        {isInline ? (
          orphanedRepositories.map((repository, index) => (
            <OrphanedRepositoryRow
              key={repository.repoFullName}
              repository={repository}
              showSeparator={index > 0}
              canManage={canManage}
              busy={states.get(repository.repoFullName)?.status === 'pending'}
              onClear={confirmRemove}
            />
          ))
        ) : (
          <FlashList
            nestedScrollEnabled
            style={orphanedListStyle}
            data={orphanedRepositories}
            extraData={extraData}
            keyExtractor={orphanedRepositoryKey}
            getItemType={orphanedRepositoryItemType}
            maintainVisibleContentPosition={{ disabled: true }}
            renderItem={renderItem}
          />
        )}
      </View>
      {dialog}
    </>
  );
});

export const OrphanedFindingsCard = OrphanedFindingsCardComponent;
