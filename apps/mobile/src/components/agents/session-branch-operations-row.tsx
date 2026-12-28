/* eslint-disable max-lines -- the row, its connected sheet and the presentational state surface share one sheet contract. */
import { useMutation, useQuery } from '@tanstack/react-query';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { AlertCircle, AlertTriangle, GitBranch, GitMerge, RotateCcw } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useSheetHost } from '@/components/ui/use-sheet-host';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { escapeBidiControls } from '@/lib/bidi';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { codeFieldTextStyle } from '@/lib/rtl-text';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

import {
  type BranchOperationsOutcome,
  type BranchOperationsPhase,
  type BranchOperationsState,
  branchOperationsTarget,
  classifyBranchOperationResult,
  dispatchBranchConflictInstruction,
  selectBranchOperationsState,
} from './branch-operations-state';
import { SessionPageSheet } from './session-page-sheet';

type SessionBranchOperationsRowProps = {
  cloudAgentSessionId: `workspace_${string}`;
};

/**
 * Session-level entry to the worktree's branch operations. Rendered only for
 * personal Cloud Agent sessions that are not read-only.
 */
export function SessionBranchOperationsRow({
  cloudAgentSessionId,
}: Readonly<SessionBranchOperationsRowProps>) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const [openSequence, setOpenSequence] = useState(0);
  return (
    <>
      <RowGroup>
        <ConfigureRow
          testID="session-context-sheet-branch-operations"
          icon={GitMerge}
          title={t('cloudAgent.branchOperations.title')}
          variant="navigation"
          onPress={() => {
            setOpenSequence(current => current + 1);
            setVisible(true);
          }}
        />
      </RowGroup>
      <SessionBranchOperationsSheet
        key={openSequence}
        visible={visible}
        cloudAgentSessionId={cloudAgentSessionId}
        onClose={() => {
          setVisible(false);
        }}
      />
    </>
  );
}

type SessionBranchOperationsSheetProps = {
  visible: boolean;
  cloudAgentSessionId: `workspace_${string}`;
  onClose: () => void;
};

function SessionBranchOperationsSheet({
  visible,
  cloudAgentSessionId,
  onClose,
}: Readonly<SessionBranchOperationsSheetProps>) {
  const { t } = useTranslation();
  const { mounted, onDismiss } = useSheetHost(visible);
  const trpc = useTRPC();
  const [phase, setPhase] = useState<BranchOperationsPhase>({ kind: 'idle' });
  const generation = useRef(0);
  const { begin: beginRestack } = useSurfaceFeedback<{ kind: 'restack' }>();
  const { begin: beginSend } = useSurfaceFeedback<{ kind: 'send' }>();

  const sessionQuery = useQuery(
    trpc.cloudAgentNext.getSession.queryOptions(
      { cloudAgentSessionId },
      { enabled: visible, retry: false }
    )
  );
  const restackMutation = useMutation(
    trpc.cloudAgentNext.restackWorktreeBranch.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onError: error => {
        toast.error(
          knownServerErrorMessage(error) ?? t('cloudAgent.branchOperations.failedDescription')
        );
      },
    })
  );
  const state = selectBranchOperationsState({ cloudAgentSessionId, query: sessionQuery, phase });

  // Closing, changing sessions or replacing the presentation retires every
  // attempt started against it; a new open starts from the fresh metadata.
  useEffect(() => {
    generation.current += 1;
    if (visible) {
      setPhase({ kind: 'idle' });
    }
  }, [cloudAgentSessionId, visible]);

  const handleRestack = async () => {
    const session = sessionQuery.data;
    if (session === undefined) {
      return;
    }
    const target = branchOperationsTarget(cloudAgentSessionId, session);
    if (target === null) {
      return;
    }
    const attempt = beginRestack();
    if (attempt === null) {
      return;
    }
    const epoch = currentAuthEpoch();
    const startGeneration = generation.current;
    setPhase({ kind: 'running' });
    try {
      const result = await restackMutation.mutateAsync({ cloudAgentSessionId });
      if (!attempt.owns() || !isCurrentAuthEpoch(epoch) || generation.current !== startGeneration) {
        attempt.abandon();
        return;
      }
      attempt.abandon();
      const classification = classifyBranchOperationResult(target, result);
      if (classification.kind === 'conflict') {
        setPhase({
          kind: 'conflict',
          result: classification.result,
          instruction: classification.instruction,
          messageId: generateMessageId(),
          review: { status: 'review' },
        });
      } else if (classification.kind === 'refused') {
        setPhase({ kind: 'error', message: classification.message });
      } else {
        setPhase({ kind: 'completed', outcome: classification.outcome });
      }
    } catch {
      if (!attempt.owns() || !isCurrentAuthEpoch(epoch) || generation.current !== startGeneration) {
        attempt.abandon();
        return;
      }
      attempt.abandon();
      setPhase({ kind: 'error', message: null });
    }
  };

  const handleSendConflict = async () => {
    if (state.kind !== 'conflict') {
      return;
    }
    const attempt = beginSend();
    if (attempt === null) {
      return;
    }
    const { target, instruction, messageId } = state;
    const epoch = currentAuthEpoch();
    const startGeneration = generation.current;
    setPhase(current =>
      current.kind === 'conflict' && current.messageId === messageId
        ? { ...current, review: { status: 'sending' } }
        : current
    );
    const outcome = await dispatchBranchConflictInstruction({
      client: trpcClient,
      target,
      instruction,
      messageId,
    });
    if (!attempt.owns() || !isCurrentAuthEpoch(epoch) || generation.current !== startGeneration) {
      attempt.abandon();
      return;
    }
    attempt.abandon();
    if (outcome.kind === 'sent') {
      setPhase({ kind: 'completed', outcome: 'sent' });
      return;
    }
    setPhase(current =>
      current.kind === 'conflict' && current.messageId === messageId
        ? { ...current, review: { status: 'failed', message: outcome.message } }
        : current
    );
  };

  if (!mounted) {
    return null;
  }
  return (
    <SessionBranchOperationsSheetView
      visible={visible}
      state={state}
      onClose={onClose}
      onDismiss={onDismiss}
      onRestack={() => {
        void handleRestack();
      }}
      onRetryLoad={() => {
        void sessionQuery.refetch();
      }}
      onSendConflict={() => {
        void handleSendConflict();
      }}
    />
  );
}

type SessionBranchOperationsSheetViewProps = {
  visible: boolean;
  state: BranchOperationsState;
  onClose: () => void;
  onDismiss?: () => void;
  onRestack: () => void;
  onRetryLoad: () => void;
  onSendConflict: () => void;
};

const COMPLETED_COPY_KEYS = {
  changed: 'cloudAgent.branchOperations.restacked',
  unchanged: 'cloudAgent.branchOperations.nothingToRestack',
  sync: 'cloudAgent.branchOperations.syncRetry',
  sent: 'cloudAgent.branchOperations.conflictSent',
} satisfies Record<BranchOperationsOutcome, string>;

const MAX_REVIEW_FILES = 10;

/**
 * The sheet's visual surface and states, kept presentational so the design
 * gate fixture renders the same UI against fixed states.
 */
export function SessionBranchOperationsSheetView({
  visible,
  state,
  onClose,
  onDismiss,
  onRestack,
  onRetryLoad,
  onSendConflict,
}: Readonly<SessionBranchOperationsSheetViewProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();
  const conflict = state.kind === 'conflict' ? state : null;
  const busy = state.kind === 'running' || conflict?.review.status === 'sending';
  let content: ReactNode = null;
  if (state.kind === 'loading') {
    content = (
      <View className="gap-3" testID="branch-operations-loading">
        <Skeleton className="h-5 w-56 max-w-full rounded bg-muted-soft" />
        <RowGroup>
          <RowSkeleton lines={1} />
          <RowSkeleton lines={1} />
        </RowGroup>
        <Skeleton className="h-12 w-32 rounded-md bg-muted-soft" />
      </View>
    );
  } else if (state.kind === 'empty') {
    content = (
      <EmptyState
        icon={GitBranch}
        title={t('cloudAgent.branchOperations.emptyTitle')}
        description={t('cloudAgent.branchOperations.emptyDescription')}
      />
    );
  } else if (state.kind === 'error') {
    const isLoadError = state.target === null;
    content = (
      <EmptyState
        icon={AlertCircle}
        title={
          isLoadError
            ? t('cloudAgent.branchOperations.loadFailedTitle')
            : t('cloudAgent.branchOperations.failedTitle')
        }
        description={
          state.message ??
          (isLoadError
            ? t('cloudAgent.branchOperations.loadFailedDescription')
            : t('cloudAgent.branchOperations.failedDescription'))
        }
        action={
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            onPress={isLoadError ? onRetryLoad : onRestack}
            testID="branch-operations-retry"
          />
        }
      />
    );
  } else {
    const completedMessage =
      state.kind === 'completed' ? t(COMPLETED_COPY_KEYS[state.outcome]) : null;
    const visibleFiles = conflict ? conflict.result.files.slice(0, MAX_REVIEW_FILES) : [];
    const filesTruncated = conflict ? conflict.result.files.length > visibleFiles.length : false;
    content = (
      <View className="gap-3">
        <Text variant="muted">{t('cloudAgent.branchOperations.description')}</Text>
        <RowGroup>
          <KvRow
            label={t('common.branch')}
            value={state.target.branch}
            testID="branch-operations-branch"
          />
          {state.target.baseBranch ? (
            <KvRow
              label={t('cloudAgent.branchOperations.baseBranch')}
              value={state.target.baseBranch}
              testID="branch-operations-base-branch"
            />
          ) : null}
        </RowGroup>
        {completedMessage ? (
          <Text variant="muted" testID="branch-operations-status">
            {completedMessage}
          </Text>
        ) : null}
        <View className="flex-row">
          <Button
            onPress={onRestack}
            loading={state.kind === 'running'}
            disabled={busy}
            accessibilityLabel={t('cloudAgent.branchOperations.restack')}
            testID="branch-operations-restack"
          >
            <Text>{t('cloudAgent.branchOperations.restack')}</Text>
          </Button>
        </View>
        {conflict ? (
          <Card testID="branch-operations-conflict">
            <View className="flex-row items-center gap-2">
              <AlertTriangle size={18} color={colors.warn} />
              <Text className="text-sm font-medium text-foreground">
                {t('cloudAgent.branchOperations.conflictTitle')}
              </Text>
            </View>
            <Text variant="muted">{t('cloudAgent.branchOperations.conflictDescription')}</Text>
            <View className="gap-1.5">
              <Text variant="caption">{t('profiles.commandLabel')}</Text>
              <Text
                variant="mono"
                className="text-foreground"
                style={codeFieldTextStyle()}
                testID="branch-operations-conflict-command"
              >
                {escapeBidiControls(conflict.result.command)}
              </Text>
            </View>
            {visibleFiles.length > 0 ? (
              <View className="gap-1.5">
                <Text variant="caption">{t('agentChat.attachmentPicker.files')}</Text>
                <View className="gap-1">
                  {visibleFiles.map(file => (
                    <Text
                      key={file}
                      variant="mono"
                      className="text-foreground"
                      style={codeFieldTextStyle()}
                    >
                      {escapeBidiControls(file)}
                    </Text>
                  ))}
                </View>
                {filesTruncated ? (
                  <Text variant="caption" testID="branch-operations-conflict-files-truncated">
                    {t('common.contentTruncated')}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {conflict.review.status === 'failed' ? (
              <Text className="text-sm text-destructive" testID="branch-operations-send-error">
                {conflict.review.message ?? t('cloudAgent.branchOperations.conflictSendFailed')}
              </Text>
            ) : null}
            <View className="flex-row">
              <Button
                loading={conflict.review.status === 'sending'}
                disabled={conflict.review.status === 'sending'}
                onPress={onSendConflict}
                accessibilityLabel={t('cloudAgent.branchOperations.sendToAgent')}
                testID="branch-operations-send"
              >
                <Text>{t('cloudAgent.branchOperations.sendToAgent')}</Text>
              </Button>
            </View>
          </Card>
        ) : null}
      </View>
    );
  }

  const centeredState = state.kind === 'empty' || state.kind === 'error';
  return (
    <SessionPageSheet visible={visible} onClose={onClose} onDismiss={onDismiss} dismissible>
      <SheetHeader
        title={t('cloudAgent.branchOperations.title')}
        onDone={onClose}
        topInset="ios-page-sheet"
      />
      {centeredState ? (
        content
      ) : (
        <ScrollView className="flex-1" contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
          {content}
        </ScrollView>
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
