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

export type FactoryChatClaim = { grantId: string; sessionId: string; kiloSessionId: string };

export function readFactoryChatClaim(storage: DurableObjectStorage['kv']): FactoryChatClaim | null {
  const stored = storage.get<unknown>(FACTORY_CHAT_CLAIM_KEY);
  return stored === undefined ? null : factoryChatClaimSchema.parse(stored);
}

export function reserveFactoryChat(
  storage: DurableObjectStorage,
  db: WorkspaceSpecDatabase,
  input: FactoryChatClaim
): 'reserved' | 'chat_conflict' | 'workspace_not_found' {
  const claim = factoryChatClaimSchema.parse(input);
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

    const existing = readFactoryChatClaim(storage.kv);
    if (existing === null) storage.kv.put(FACTORY_CHAT_CLAIM_KEY, claim);
    else if (
      existing.grantId !== claim.grantId ||
      existing.sessionId !== claim.sessionId ||
      existing.kiloSessionId !== claim.kiloSessionId
    ) {
      return 'chat_conflict';
    }
    return 'reserved';
  });
}
