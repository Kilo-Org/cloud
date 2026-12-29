import { FlashList } from '@shopify/flash-list';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { GitBranch } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import {
  type StackedWorkspaceCandidate,
  stackedWorkspaceCandidateLabel,
} from './stacked-workspace-state';

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;
const CANDIDATE_ROW_ESTIMATE = 56;
const LIST_MAX_HEIGHT = 384;

function listStyle(height: number): ViewStyle {
  return { height: Math.min(LIST_MAX_HEIGHT, height), flex: 0 };
}

type StackedWorkspaceSheetProps = {
  visible: boolean;
  onClose: () => void;
  candidates: StackedWorkspaceCandidate[];
  selectedWorktreeId: string | null;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
  onSelect: (candidate: StackedWorkspaceCandidate) => void;
};

/**
 * The recent personal-workspace picker for stacking a new Cloud Agent session
 * on an existing workspace branch. Four data states: loading skeletons, the
 * load error with retry, the empty state, and the selectable rows.
 */
export function StackedWorkspaceSheet({
  visible,
  onClose,
  candidates,
  selectedWorktreeId,
  isLoading,
  isError,
  isFetching,
  onRetry,
  onSelect,
}: Readonly<StackedWorkspaceSheetProps>) {
  const { t } = useTranslation();

  const renderCandidate = useCallback(
    ({ item, index }: { item: StackedWorkspaceCandidate | undefined; index: number }) => {
      if (item === undefined) {
        return null;
      }
      const selected = item.worktreeId === selectedWorktreeId;
      const pr =
        item.prNumber !== null
          ? t('agentChat.newSession.stackedWorkspacePr', { number: item.prNumber })
          : null;
      const subtitle = [item.repository, pr].filter((part): part is string => part !== null);
      return (
        <RowGroupItem
          leadingTile
          position={rowGroupPosition({ first: index === 0, last: index === candidates.length - 1 })}
        >
          <RowFrame
            icon={GitBranch}
            title={stackedWorkspaceCandidateLabel(item)}
            subtitle={
              subtitle.length > 0
                ? { text: subtitle.join(' · '), numberOfLines: 1 }
                : { text: item.sessionId, numberOfLines: 1 }
            }
            trailing={{ kind: 'check', selected }}
            onPress={() => {
              onSelect(item);
              onClose();
            }}
            accessibilityState={{ selected }}
            testID={`stacked-workspace-candidate-${item.worktreeId}`}
          />
        </RowGroupItem>
      );
    },
    [candidates.length, onClose, onSelect, selectedWorktreeId, t]
  );
  const keyExtractor = useCallback(
    (item: StackedWorkspaceCandidate | undefined, index: number) =>
      item?.worktreeId ?? String(index),
    []
  );

  let body: ReactNode = null;
  if (isLoading) {
    body = (
      <RowGroup leadingTile>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle rowFrame />
        ))}
      </RowGroup>
    );
  } else if (isError) {
    body = (
      <QueryError
        variant="server"
        title={t('agentChat.newSession.stackedWorkspaceLoadFailed')}
        message={t('agentChat.newSession.stackedWorkspaceLoadFailedDescription')}
        placement="top"
        compact
        onRetry={onRetry}
        isRetrying={isFetching}
      />
    );
  } else if (candidates.length === 0) {
    body = (
      <EmptyState
        icon={GitBranch}
        title={t('agentChat.newSession.stackedWorkspaceEmptyTitle')}
        description={t('agentChat.newSession.stackedWorkspaceEmptyDescription')}
        placement="top"
        compact
      />
    );
  } else {
    body = (
      <FlashList<StackedWorkspaceCandidate>
        data={candidates}
        keyExtractor={keyExtractor}
        renderItem={renderCandidate}
        style={listStyle(candidates.length * CANDIDATE_ROW_ESTIMATE)}
        maintainVisibleContentPosition={{ disabled: true }}
      />
    );
  }

  return (
    <Sheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('agentChat.newSession.stackedWorkspacePickerTitle')}
        onDone={onClose}
        variant="close"
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>{body}</View>
    </Sheet>
  );
}
