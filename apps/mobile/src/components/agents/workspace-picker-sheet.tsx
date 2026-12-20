import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { PickerSheet } from '@/components/picker-sheet';
import { QueryError } from '@/components/query-error';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Info, SearchX } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { Text } from '@/components/ui/text';
import { type StackedWorkspaceTarget } from '@/lib/picker-bridge';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { useDetailScreenBottomPadding, useSideInsetMarginStyle } from '@/lib/screen-insets';

const SKELETON_ROW_COUNT = 4;

export type WorkspacePickerRow = {
  worktreeId: string;
  name: string;
  branch: string | null;
  gitUrl: string | null;
  stackDepth?: number;
};

type WorkspacePickerSheetProps = {
  workspaces: readonly WorkspacePickerRow[];
  currentWorktreeId: string | null;
  search: string;
  onSearchChange: (text: string) => void;
  isLoading: boolean;
  isError: boolean;
  errorMessage: string | null;
  isRetrying: boolean;
  onRetry: () => void;
  onSelect: (target: StackedWorkspaceTarget) => void;
  onClose: () => void;
};

/**
 * The new-session workspace picker body. Presented by the
 * `agent-chat/workspace-picker` formSheet route and reused by the design-gate
 * fixture so every state is measured from the same layout.
 */
export function WorkspacePickerSheet({
  workspaces,
  currentWorktreeId,
  search,
  onSearchChange,
  isLoading,
  isError,
  errorMessage,
  isRetrying,
  onRetry,
  onSelect,
  onClose,
}: Readonly<WorkspacePickerSheetProps>) {
  const { t } = useTranslation();
  const bottomClearance = useDetailScreenBottomPadding();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const trimmedSearch = search.trim();

  let body: ReactNode = null;
  if (isLoading) {
    body = (
      <View className="px-4 pt-3">
        <RowGroup>
          {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
            <RowSkeleton key={index} subtitle />
          ))}
        </RowGroup>
      </View>
    );
  } else if (isError) {
    body = (
      <QueryError
        placement="top"
        inset="gutter"
        title={t('agentChat.workspacePicker.loadError')}
        message={errorMessage ?? undefined}
        onRetry={onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (workspaces.length === 0) {
    body = (
      <EmptyState
        icon={trimmedSearch ? SearchX : Info}
        title={
          trimmedSearch
            ? t('agentChat.workspacePicker.noMatches')
            : t('agentChat.workspacePicker.noWorkspaces')
        }
        description={
          trimmedSearch
            ? t('agents.sessionList.tryDifferentSearch')
            : t('agentChat.workspacePicker.noWorkspacesDescription')
        }
      />
    );
  } else {
    body = (
      <ScrollView
        style={sideInsetMarginStyle}
        className="flex-1"
        nestedScrollEnabled
        {...SEARCHABLE_PICKER_LIST_PROPS}
        contentContainerStyle={{ paddingBottom: bottomClearance }}
      >
        {workspaces.map(workspace => (
          <ChoiceRow
            key={workspace.worktreeId}
            className="border-b-[0.5px] border-hair-soft"
            selected={workspace.worktreeId === currentWorktreeId}
            accessibleName={t('agentChat.workspacePicker.accessibility', {
              label: workspace.name,
            })}
            onPress={() => {
              dismissSearchPickerKeyboard();
              onSelect({
                worktreeId: workspace.worktreeId,
                name: workspace.name,
                branch: workspace.branch,
              });
            }}
          >
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-medium" numberOfLines={1} ellipsizeMode="middle">
                {workspace.name}
              </Text>
              {workspace.branch ? (
                <Text variant="caption" className="mt-0.5" numberOfLines={1}>
                  {workspace.branch}
                </Text>
              ) : null}
            </View>
          </ChoiceRow>
        ))}
      </ScrollView>
    );
  }

  return (
    <PickerSheet
      title={t('agentChat.workspacePicker.title')}
      onDone={onClose}
      onCancel={onClose}
      scrollable={false}
      headerContent={
        <SearchField
          className="mx-4 my-3"
          accessibilityLabel={t('agentChat.workspacePicker.searchLabel')}
          placeholder={t('agentChat.workspacePicker.searchPlaceholder')}
          hasText={search.length > 0}
          onChangeText={onSearchChange}
          busy={isRetrying ? t('common.loading') : undefined}
        />
      }
    >
      {body}
    </PickerSheet>
  );
}
