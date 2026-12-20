import { useCallback, useEffect, useRef, useState } from 'react';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import {
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';

import { trpcClient } from '@/lib/trpc';

import {
  createRefusedBranchOperationResult,
  isCompletedBranchOperation,
  orderRestackTargets,
  type RestackStackResult,
  restackStackTargets,
  type WorktreeBranchOperation,
  type WorktreeBranchOperationResult,
  type WorktreeBranchOperationTarget,
} from './stacked-workspace-operations';

type BranchInstructionDispatchResult = 'sent' | 'manual' | 'failed';

type StackedWorkspaceOperations = {
  isPending: boolean;
  restack: (target: WorktreeBranchOperationTarget) => Promise<WorktreeBranchOperationResult>;
  sync: (target: WorktreeBranchOperationTarget) => Promise<WorktreeBranchOperationResult>;
  restackStack: (targets: readonly WorktreeBranchOperationTarget[]) => Promise<RestackStackResult>;
  dispatchInstruction: (
    target: WorktreeBranchOperationTarget,
    instruction: string
  ) => Promise<BranchInstructionDispatchResult>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

/**
 * Single-flight branch operations for one stacked workspace sheet. Every
 * attempt owns a generation: an unmount or a newer attempt retires the old
 * one, so a late answer never publishes a pending state or completion for a
 * surface that has moved on.
 */
export function useStackedWorkspaceOperations({
  organizationId,
  onCompleted,
}: {
  organizationId?: string;
  onCompleted?: () => void;
}): StackedWorkspaceOperations {
  const pendingRef = useRef(false);
  const generationRef = useRef(0);
  const [isPending, setIsPending] = useState(false);

  useEffect(
    () => () => {
      generationRef.current += 1;
    },
    []
  );

  const runOperation = useCallback(
    async (
      operation: WorktreeBranchOperation,
      target: WorktreeBranchOperationTarget
    ): Promise<WorktreeBranchOperationResult> => {
      const sessionId = cloudAgentSessionIdSchema.safeParse(target.cloudAgentSessionId);
      if (!sessionId.success) {
        return createRefusedBranchOperationResult(
          operation,
          'branch_mismatch',
          'The worktree does not have a Cloud Agent session to operate on.'
        );
      }
      const generation = generationRef.current;
      const runMutation = (): Promise<WorktreeBranchOperationResult> => {
        if (operation === 'sync') {
          return organizationId
            ? trpcClient.organizations.cloudAgentNext.syncWorktreeBranch.mutate({
                organizationId,
                cloudAgentSessionId: sessionId.data,
              })
            : trpcClient.cloudAgentNext.syncWorktreeBranch.mutate({
                cloudAgentSessionId: sessionId.data,
              });
        }
        return organizationId
          ? trpcClient.organizations.cloudAgentNext.restackWorktreeBranch.mutate({
              organizationId,
              cloudAgentSessionId: sessionId.data,
            })
          : trpcClient.cloudAgentNext.restackWorktreeBranch.mutate({
              cloudAgentSessionId: sessionId.data,
            });
      };
      try {
        const result = await runMutation();
        if (generation === generationRef.current && isCompletedBranchOperation(result)) {
          onCompleted?.();
        }
        return result;
      } catch (error) {
        return createRefusedBranchOperationResult(
          operation,
          'remote_branch_not_changed',
          errorMessage(error)
        );
      }
    },
    [onCompleted, organizationId]
  );

  const runSingleFlight = useCallback(
    async (
      work: () => Promise<WorktreeBranchOperationResult>,
      operation: WorktreeBranchOperation
    ): Promise<WorktreeBranchOperationResult> => {
      if (pendingRef.current) {
        return createRefusedBranchOperationResult(
          operation,
          'turn_running',
          'Another branch operation is already running.'
        );
      }
      pendingRef.current = true;
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      setIsPending(true);
      try {
        return await work();
      } finally {
        if (generation === generationRef.current) {
          pendingRef.current = false;
          setIsPending(false);
        }
      }
    },
    []
  );

  const restack = useCallback(
    (target: WorktreeBranchOperationTarget) =>
      runSingleFlight(() => runOperation('restack', target), 'restack'),
    [runOperation, runSingleFlight]
  );

  const sync = useCallback(
    (target: WorktreeBranchOperationTarget) =>
      runSingleFlight(() => runOperation('sync', target), 'sync'),
    [runOperation, runSingleFlight]
  );

  const restackStack = useCallback(
    async (targets: readonly WorktreeBranchOperationTarget[]): Promise<RestackStackResult> => {
      if (pendingRef.current) {
        const target = orderRestackTargets(targets)[0];
        return {
          results: [],
          stopped: target
            ? {
                target,
                result: createRefusedBranchOperationResult(
                  'restack',
                  'turn_running',
                  'Another branch operation is already running.'
                ),
              }
            : null,
        };
      }
      pendingRef.current = true;
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      setIsPending(true);
      try {
        return await restackStackTargets(targets, target => runOperation('restack', target));
      } finally {
        if (generation === generationRef.current) {
          pendingRef.current = false;
          setIsPending(false);
        }
      }
    },
    [runOperation]
  );

  const dispatchInstruction = useCallback(
    async (
      target: WorktreeBranchOperationTarget,
      instruction: string
    ): Promise<BranchInstructionDispatchResult> => {
      const sessionId = cloudAgentSessionIdSchema.safeParse(target.cloudAgentSessionId);
      const worktreeId = cloudAgentWorktreeIdSchema.safeParse(target.worktreeId);
      if (!sessionId.success || !worktreeId.success) {
        return 'failed';
      }
      try {
        const session = organizationId
          ? await trpcClient.organizations.cloudAgentNext.getSession.query({
              organizationId,
              cloudAgentSessionId: sessionId.data,
            })
          : await trpcClient.cloudAgentNext.getSession.query({
              cloudAgentSessionId: sessionId.data,
            });
        if (!session.userId || !session.model || !session.mode) {
          return 'failed';
        }
        const payload = {
          cloudAgentSessionId: sessionId.data,
          payload: {
            type: 'prompt' as const,
            prompt: instruction,
            mode: session.mode,
            model: session.model,
          },
          expectedWorktreeId: worktreeId.data,
          messageId: generateMessageId(),
        };
        const send = organizationId
          ? trpcClient.organizations.cloudAgentNext.sendMessage.mutate({
              ...payload,
              organizationId,
            })
          : trpcClient.cloudAgentNext.sendMessage.mutate(payload);
        await send;
        return 'sent';
      } catch {
        return 'failed';
      }
    },
    [organizationId]
  );

  return { isPending, restack, sync, restackStack, dispatchInstruction };
}
