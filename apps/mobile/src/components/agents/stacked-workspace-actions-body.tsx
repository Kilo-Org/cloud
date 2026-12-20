import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AlertTriangle, Info } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { TOOL_VALUE_SURFACE_CLASS } from './tool-cards/value-surface';
import {
  type StackedWorkspaceActionsState,
  type StackedWorkspaceConflictState,
} from './stacked-workspace-operations';

const SKELETON_ROW_COUNT = 4;

type StackedWorkspaceActionsBodyProps = {
  state: StackedWorkspaceActionsState;
  notice: string | null;
  conflict: StackedWorkspaceConflictState | null;
  isRoot: boolean;
  isPending: boolean;
  isRetrying: boolean;
  onRetryData?: () => void;
  onSync: () => void;
  onRestack: () => void;
  onRestackStack: () => void;
  onSendToAgent: () => void;
  onStackNewSession: () => void;
};

/** The body content of the stacked-workspace branch operations sheet. */
export function StackedWorkspaceActionsBody({
  state,
  notice,
  conflict,
  isRoot,
  isPending,
  isRetrying,
  onRetryData,
  onSync,
  onRestack,
  onRestackStack,
  onSendToAgent,
  onStackNewSession,
}: Readonly<StackedWorkspaceActionsBodyProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const ready = state.status === 'ready' ? state : null;
  const stack = ready ? ready.stack : [];

  if (state.status === 'loading') {
    return (
      <RowGroup>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} tile subtitle />
        ))}
      </RowGroup>
    );
  }

  if (state.status === 'empty') {
    return (
      <EmptyState
        placement="top"
        icon={Info}
        title={t('agentChat.stackedWorkspace.noWorkspace')}
        description={t('agentChat.stackedWorkspace.noWorkspaceDescription')}
      />
    );
  }

  if (state.status === 'error') {
    return (
      <QueryError
        placement="top"
        title={t('agentChat.stackedWorkspace.couldNotLoad')}
        message={state.message || undefined}
        onRetry={onRetryData}
        isRetrying={isRetrying}
      />
    );
  }

  if (!ready) {
    return null;
  }

  return (
    <>
      <Card>
        <Text variant="muted">{t('agentChat.stackedWorkspace.sheetSubtitle')}</Text>
        <KvRow
          label={t('common.branch')}
          value={ready.branch ?? t('common.unknown')}
          valueFace="mono"
        />
        {ready.baseBranch ? (
          <KvRow
            label={t('agentChat.stackedWorkspace.baseLabel')}
            value={ready.baseBranch}
            valueFace="mono"
          />
        ) : null}
      </Card>

      <View className="flex-row flex-wrap gap-2">
        {isRoot && stack.length > 1 ? (
          <Button
            variant="outline"
            size="sm"
            disabled={isPending}
            loading={isPending}
            onPress={onRestackStack}
          >
            {t('agentChat.stackedWorkspace.restackStack')}
          </Button>
        ) : null}
        <Button variant="outline" size="sm" disabled={isPending} onPress={onRestack}>
          {t('agentChat.stackedWorkspace.restack')}
        </Button>
        <Button variant="secondary" size="sm" disabled={isPending} onPress={onSync}>
          {t('agentChat.stackedWorkspace.sync')}
        </Button>
        <Button variant="secondary" size="sm" disabled={isPending} onPress={onStackNewSession}>
          {t('agentChat.stackedWorkspace.stackNewSession')}
        </Button>
      </View>

      {notice ? (
        <Text variant="muted" testID="stacked-workspace-notice">
          {notice}
        </Text>
      ) : null}

      {conflict ? (
        <Card testID="stacked-workspace-conflict">
          <View className="flex-row items-center gap-2">
            <AlertTriangle size={16} color={colors.destructive} />
            <Text className="text-base font-semibold text-foreground">
              {t('agentChat.stackedWorkspace.conflictTitle')}
            </Text>
          </View>
          <Text variant="muted">{t('agentChat.stackedWorkspace.conflictDescription')}</Text>
          {conflict.files.length > 0 ? (
            <Text variant="caption">
              {t('agentChat.stackedWorkspace.conflictFiles', {
                files: conflict.files.join(', '),
              })}
            </Text>
          ) : null}
          <View className={TOOL_VALUE_SURFACE_CLASS}>
            <SelectableText className="text-sm text-foreground">
              {conflict.instruction}
            </SelectableText>
          </View>
          <Button variant="default" size="sm" onPress={onSendToAgent}>
            {t('agentChat.stackedWorkspace.sendToAgent')}
          </Button>
        </Card>
      ) : null}

      <View className="gap-3">
        <Text variant="caption">{t('agentChat.stackedWorkspace.stackTitle')}</Text>
        {stack.length === 0 ? (
          <Text variant="muted">{t('agentChat.stackedWorkspace.noStack')}</Text>
        ) : (
          <RowGroup>
            {stack.map(target => (
              <KvRow
                key={target.worktreeId}
                label={target.label}
                value={target.branch ?? t('common.unknown')}
                valueFace="mono"
              />
            ))}
          </RowGroup>
        )}
      </View>
    </>
  );
}
