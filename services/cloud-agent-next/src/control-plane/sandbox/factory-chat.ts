import {
  clientKiloSessionIdSchema,
  workspaceAnchorSessionIdSchema,
  workspaceAnchorSessionId,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { worktreeDeletionStarted } from './worktree-deletion.js';
import { readWorkspaceSpec, type WorkspaceSpecDatabase } from './workspace-spec.js';

const FACTORY_CHAT_CLAIM_KEY = 'factory_chat_claim';

const factoryChatClaimSchema = z.object({
  grantId: z.uuid(),
  sessionId: workspaceAnchorSessionIdSchema,
  kiloSessionId: clientKiloSessionIdSchema,
});
const factoryChatReservationSchema = factoryChatClaimSchema.extend({
  rollbackToken: z.uuid().optional(),
});

export type FactoryChatClaim = { grantId: string; sessionId: string; kiloSessionId: string };
export type FactoryChatReservation = FactoryChatClaim & { rollbackToken?: string };

export function readFactoryChatClaim(storage: DurableObjectStorage['kv']): FactoryChatClaim | null {
  const stored = storage.get<unknown>(FACTORY_CHAT_CLAIM_KEY);
  return stored === undefined ? null : factoryChatClaimSchema.parse(stored);
}

export function reserveFactoryChat(
  storage: DurableObjectStorage,
  db: WorkspaceSpecDatabase,
  input: FactoryChatReservation
): 'reserved' | 'chat_conflict' | 'workspace_not_found' {
  const claim = factoryChatReservationSchema.parse(input);
  return storage.transactionSync(() => {
    const workspace = readWorkspaceSpec(db);
    if (
      workspace?.contract !== 'sandbox_v1' ||
      workspace.spec.factoryGrantId !== claim.grantId ||
      workspace.desiredState === 'deleted' ||
      workspaceAnchorSessionId(workspace.workspaceId) !== claim.sessionId ||
      worktreeDeletionStarted(storage.kv, workspace.workspaceId)
    ) {
      return 'workspace_not_found';
    }

    const stored = storage.kv.get<unknown>(FACTORY_CHAT_CLAIM_KEY);
    if (stored === undefined) {
      storage.kv.put(FACTORY_CHAT_CLAIM_KEY, claim);
      return 'reserved';
    }
    const existing = factoryChatReservationSchema.parse(stored);
    if (
      existing.grantId !== claim.grantId ||
      existing.sessionId !== claim.sessionId ||
      existing.kiloSessionId !== claim.kiloSessionId
    ) {
      return 'chat_conflict';
    }
    // A replay can commit ownership even if the first attempt reports a definite refusal.
    if (existing.rollbackToken !== undefined) {
      storage.kv.put(FACTORY_CHAT_CLAIM_KEY, factoryChatClaimSchema.parse(existing));
    }
    return 'reserved';
  });
}

export function releaseFactoryChatReservation(
  storage: DurableObjectStorage,
  input: FactoryChatClaim & { rollbackToken: string }
): void {
  storage.transactionSync(() => {
    const stored = storage.kv.get<unknown>(FACTORY_CHAT_CLAIM_KEY);
    if (stored === undefined) return;
    const existing = factoryChatReservationSchema.parse(stored);
    if (
      existing.rollbackToken !== undefined &&
      existing.grantId === input.grantId &&
      existing.sessionId === input.sessionId &&
      existing.kiloSessionId === input.kiloSessionId &&
      existing.rollbackToken === input.rollbackToken
    ) {
      storage.kv.delete(FACTORY_CHAT_CLAIM_KEY);
    }
  });
}
