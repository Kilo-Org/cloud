import { type ReactElement, useState } from 'react';
import { Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { RefusalStatus } from '@/components/refusal-status';
import { SheetHeader } from '@/components/sheet-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { IconButton } from '@/components/ui/icon-button';
import { ChevronDown, GitBranch, X } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useSheetHost } from '@/components/ui/use-sheet-host';
import { FIELD_TRIGGER_BODY_CLASS, FIELD_TRIGGER_FRAME_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import {
  type StackedWorkspaceCandidate,
  stackedWorkspaceDisplayLabel,
  type StackedWorkspacePreflight,
} from './stacked-workspace-state';

const STACKED_WORKSPACE_LIST_MAX_WINDOW_FRACTION = 0.5;

type StackedWorkspacePickerProps = {
  candidates: readonly StackedWorkspaceCandidate[];
  isLoadingCandidates: boolean;
  isCandidatesError: boolean;
  onRetryCandidates: () => void;
  preflight: StackedWorkspacePreflight;
  onSelect: (candidate: StackedWorkspaceCandidate) => void;
  onRemove: () => void;
  onRetryPreflight?: () => void;
  disabled?: boolean;
  /** Opens the sheet on mount for the development fixture. */
  initialOpen?: boolean;
};

/**
 * Opt-in stacked-workspace picker for personal cloud sessions. The trigger
 * names the chosen recent workspace, the inline status surfaces preflight
 * loading and refusals, and the sheet lists recent workspaces in the shared
 * loading, empty, error, and ready states.
 */
export function StackedWorkspacePicker({
  candidates,
  isLoadingCandidates,
  isCandidatesError,
  onRetryCandidates,
  preflight,
  onSelect,
  onRemove,
  onRetryPreflight = () => undefined,
  disabled = false,
  initialOpen = false,
}: Readonly<StackedWorkspacePickerProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const { height: windowHeight } = useWindowDimensions();
  const [open, setOpen] = useState(initialOpen);
  const host = useSheetHost(open);
  const { target, status, message, repository, baseBranch } = preflight;
  const triggerLabel =
    target === null
      ? t('agentChat.newSession.stackPlaceholder')
      : stackedWorkspaceDisplayLabel({
          worktreeId: target.worktreeId,
          repository: repository?.fullName ?? target.repository,
          branch: baseBranch ?? target.branch,
          title: target.title,
        });
  const candidateListMaxHeight = Math.round(
    windowHeight * STACKED_WORKSPACE_LIST_MAX_WINDOW_FRACTION
  );

  function openSheet() {
    if (disabled) {
      return;
    }
    setOpen(true);
  }

  function closeSheet() {
    setOpen(false);
  }

  const handleSheetDismiss = host.onDismiss;

  function renderSheetContent(): ReactElement {
    if (isLoadingCandidates) {
      return (
        <View className="items-center justify-center gap-2 py-6">
          <ActivityIndicator size="small" color={colors.mutedForeground} />
          <Text variant="muted">{t('agentChat.newSession.stackLoading')}</Text>
        </View>
      );
    }
    if (isCandidatesError) {
      return (
        <QueryError
          placement="top"
          compact
          variant="server"
          title={t('agentChat.newSession.stackCandidatesErrorTitle')}
          message={t('agentChat.newSession.stackCandidatesErrorDescription')}
          onRetry={onRetryCandidates}
        />
      );
    }
    if (candidates.length === 0) {
      return (
        <EmptyState
          placement="top"
          align="start"
          compact
          icon={GitBranch}
          title={t('agentChat.newSession.stackCandidatesEmptyTitle')}
          description={t('agentChat.newSession.stackCandidatesEmptyDescription')}
        />
      );
    }
    return (
      <RowGroup>
        {candidates.map(candidate => {
          const label = stackedWorkspaceDisplayLabel(candidate);
          const description =
            candidate.title.length > 0 && candidate.title !== label ? candidate.title : undefined;
          return (
            <ChoiceRow
              key={candidate.worktreeId}
              label={label}
              description={description}
              selected={target?.worktreeId === candidate.worktreeId}
              onPress={() => {
                onSelect(candidate);
                closeSheet();
              }}
            />
          );
        })}
      </RowGroup>
    );
  }

  return (
    <View className="gap-2">
      <FormFieldLabel label={t('agentChat.newSession.stackOnLabel')} />
      <View className="flex-row items-center gap-2">
        <Pressable
          onPress={openSheet}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.newSession.stackTriggerAccessibility', {
            label: triggerLabel,
          })}
          accessibilityState={{ disabled }}
          className={cn(FIELD_TRIGGER_FRAME_CLASS, 'flex-1', disabled && 'opacity-50')}
        >
          <View className={cn(FIELD_TRIGGER_BODY_CLASS, 'justify-between')}>
            <Text
              className={cn(
                'min-w-0 flex-1 text-base',
                target === null ? 'text-muted-foreground' : 'text-foreground'
              )}
              numberOfLines={1}
            >
              {triggerLabel}
            </Text>
            <ChevronDown size={14} color={colors.mutedForeground} />
          </View>
        </Pressable>
        {target === null ? null : (
          <IconButton
            onPress={onRemove}
            disabled={disabled}
            accessibilityLabel={t('agentChat.newSession.stackRemove')}
            className={cn(disabled && 'opacity-50')}
          >
            <X size={18} color={colors.mutedForeground} />
          </IconButton>
        )}
      </View>

      {status === 'loading' ? (
        <View className="flex-row items-center gap-2">
          <ActivityIndicator size="small" color={colors.mutedForeground} />
          <Text variant="muted">{t('agentChat.newSession.stackLoading')}</Text>
        </View>
      ) : null}

      {status === 'error' || status === 'invalid' ? (
        <RefusalStatus
          message={message ?? t('agentChat.newSession.stackUnavailable')}
          action={
            preflight.retryable
              ? { label: t('common.retry'), onPress: onRetryPreflight }
              : undefined
          }
          className="text-sm"
        />
      ) : null}

      {status === 'ready' && baseBranch !== null ? (
        <Text variant="muted">
          {t('agentChat.newSession.stackReadyNote', { branch: baseBranch })}
        </Text>
      ) : null}

      {host.mounted ? (
        <Sheet visible={open} onClose={closeSheet} onDismiss={handleSheetDismiss}>
          <SheetHeader
            title={t('agentChat.newSession.stackPickerTitle')}
            onDone={closeSheet}
            variant="close"
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
          />
          <ScrollView
            style={{ maxHeight: candidateListMaxHeight }}
            contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
            showsVerticalScrollIndicator={false}
          >
            {renderSheetContent()}
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
