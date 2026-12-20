import { useState } from 'react';
import { type Href } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { Sheet } from '@/components/ui/sheet';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { buildStackedNewSessionHref } from './new-session-prefill';
import { SheetFocusSink } from './sheet-focus-sink';
import { StackedWorkspaceActionsBody } from './stacked-workspace-actions-body';
import {
  buildBranchConflictInstruction,
  isCompletedBranchOperation,
  type StackedWorkspaceActionsState,
  type StackedWorkspaceConflictState,
  type WorktreeBranchOperationResult,
  type WorktreeBranchOperationTarget,
} from './stacked-workspace-operations';
import { useStackedWorkspaceOperations } from './use-stacked-workspace-operations';
import { useStackedWorkspaceActionsData } from './use-stacked-workspace-source';

const SHEET_BODY_MAX_WINDOW_FRACTION = 0.6;

type StackedWorkspaceInitialConflict = {
  target?: WorktreeBranchOperationTarget;
  instruction: string;
  files: readonly string[];
};

type StackedWorkspaceActionsSheetProps = {
  visible: boolean;
  onClose: () => void;
  state: StackedWorkspaceActionsState;
  organizationId?: string;
  isRetrying?: boolean;
  onRetryData?: () => void;
  /** Seeds the conflict block for the design-gate fixture and preview tests. */
  initialConflict?: StackedWorkspaceInitialConflict;
};

function fallbackTarget(state: Extract<StackedWorkspaceActionsState, { status: 'ready' }>) {
  const current = state.stack.find(target => target.worktreeId === state.worktreeId);
  if (current) {
    return current;
  }
  return {
    worktreeId: state.worktreeId,
    cloudAgentSessionId: state.cloudAgentSessionId,
    branch: state.branch,
    baseBranch: state.baseBranch,
    label: state.branch ?? state.worktreeId,
    prNumber: null,
    prState: null,
    prUrl: null,
    stackNumber: null,
    stackPosition: 0,
    isRoot: true,
  } satisfies WorktreeBranchOperationTarget;
}

/**
 * The stacked-workspace branch operations sheet: branch metadata, the stack
 * layers, Sync/Restack/Restack stack, conflict guidance with a Send to agent
 * action, and a shortcut to stack a new session on this workspace.
 */
export function StackedWorkspaceActionsSheet({
  visible,
  onClose,
  state,
  organizationId,
  isRetrying = false,
  onRetryData,
  initialConflict,
}: Readonly<StackedWorkspaceActionsSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const operations = useStackedWorkspaceOperations({ organizationId, onCompleted: onRetryData });
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<StackedWorkspaceConflictState | null>(() =>
    initialConflict
      ? {
          target: initialConflict.target ?? null,
          instruction: initialConflict.instruction,
          files: initialConflict.files,
        }
      : null
  );

  function showConflict(
    target: WorktreeBranchOperationTarget,
    result: WorktreeBranchOperationResult
  ) {
    if (result.status !== 'conflict') {
      return;
    }
    setNotice(null);
    setConflict({
      target,
      instruction: buildBranchConflictInstruction(target, result),
      files: result.files,
    });
  }

  function showResult(
    target: WorktreeBranchOperationTarget,
    result: WorktreeBranchOperationResult,
    requested: 'sync' | 'restack'
  ) {
    if (result.status === 'conflict') {
      showConflict(target, result);
      return;
    }
    setConflict(null);
    if (result.status === 'refused') {
      setNotice(result.message || t('agentChat.stackedWorkspace.resultRefusedFallback'));
      return;
    }
    if (requested === 'sync') {
      setNotice(
        result.status === 'unchanged'
          ? t('agentChat.stackedWorkspace.resultUnchanged')
          : t('agentChat.stackedWorkspace.resultSynced')
      );
      return;
    }
    if (result.operation === 'sync') {
      setNotice(t('agentChat.stackedWorkspace.resultSyncFallback'));
      return;
    }
    setNotice(
      result.status === 'unchanged'
        ? t('agentChat.stackedWorkspace.resultUnchanged')
        : t('agentChat.stackedWorkspace.resultRestacked')
    );
  }

  async function handleSync() {
    if (state.status !== 'ready') {
      return;
    }
    const target = fallbackTarget(state);
    setNotice(null);
    const result = await operations.sync(target);
    showResult(target, result, 'sync');
  }

  async function handleRestack() {
    if (state.status !== 'ready') {
      return;
    }
    const target = fallbackTarget(state);
    setNotice(null);
    const result = await operations.restack(target);
    showResult(target, result, 'restack');
  }

  async function handleRestackStack() {
    if (state.status !== 'ready') {
      return;
    }
    setNotice(null);
    const outcome = await operations.restackStack(state.stack);
    if (outcome.stopped) {
      const { target, result } = outcome.stopped;
      if (result.status === 'conflict') {
        showConflict(target, result);
        return;
      }
      setConflict(null);
      if (result.status === 'refused') {
        setNotice(result.message || t('agentChat.stackedWorkspace.resultRefusedFallback'));
        return;
      }
      if (isCompletedBranchOperation(result) && result.operation === 'sync') {
        setNotice(t('agentChat.stackedWorkspace.resultStackStoppedSync'));
        return;
      }
      setNotice(t('agentChat.stackedWorkspace.operationFailed'));
      return;
    }
    setConflict(null);
    const changed = outcome.results.filter(step => step.result.status === 'changed').length;
    setNotice(
      changed > 0
        ? t('agentChat.stackedWorkspace.resultStackDone')
        : t('agentChat.stackedWorkspace.resultUnchanged')
    );
  }

  async function handleSendToAgent() {
    const active = conflict;
    if (active === null) {
      return;
    }
    if (active.target === null) {
      return;
    }
    const result = await operations.dispatchInstruction(active.target, active.instruction);
    if (result === 'sent') {
      setConflict(null);
      setNotice(t('agentChat.stackedWorkspace.conflictSent'));
      return;
    }
    setNotice(t('agentChat.stackedWorkspace.conflictSendFailed'));
  }

  function handleStackNewSession() {
    if (state.status !== 'ready') {
      return;
    }
    const worktreeId = state.worktreeId;
    onClose();
    void (async () => {
      const { router } = await import('expo-router');
      router.push(buildStackedNewSessionHref({ organizationId, worktreeId }) as Href);
    })();
  }

  let isRoot = false;
  if (state.status === 'ready') {
    isRoot = fallbackTarget(state).isRoot;
  }

  return (
    <Sheet visible={visible} onClose={onClose}>
      <View style={{ paddingBottom: insets.bottom }}>
        <SheetFocusSink />
        <SheetHeader
          title={t('agentChat.stackedWorkspace.sheetTitle')}
          onDone={onClose}
          variant="close"
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <ScrollView
          contentContainerClassName={SCREEN_BODY_CLASS}
          style={{ maxHeight: Math.round(windowHeight * SHEET_BODY_MAX_WINDOW_FRACTION) }}
        >
          <StackedWorkspaceActionsBody
            state={state}
            notice={notice}
            conflict={conflict}
            isRoot={isRoot}
            isPending={operations.isPending}
            isRetrying={isRetrying}
            onRetryData={onRetryData}
            onSync={() => {
              void handleSync();
            }}
            onRestack={() => {
              void handleRestack();
            }}
            onRestackStack={() => {
              void handleRestackStack();
            }}
            onSendToAgent={() => {
              void handleSendToAgent();
            }}
            onStackNewSession={handleStackNewSession}
          />
        </ScrollView>
      </View>
    </Sheet>
  );
}

/** Fetches the workspace stack for the session and renders the sheet. */
export function StackedWorkspaceActionsSheetLoader({
  visible,
  onClose,
  cloudAgentSessionId,
  organizationId,
}: {
  visible: boolean;
  onClose: () => void;
  cloudAgentSessionId: string;
  organizationId?: string;
}) {
  const { state, isRetrying, retry } = useStackedWorkspaceActionsData({
    cloudAgentSessionId,
    organizationId,
    enabled: visible,
  });
  return (
    <StackedWorkspaceActionsSheet
      visible={visible}
      onClose={onClose}
      state={state}
      organizationId={organizationId}
      isRetrying={isRetrying}
      onRetryData={retry}
    />
  );
}
