import { TRPCError } from '@trpc/server';
import {
  CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@kilocode/session-ingest-contracts';

export {
  CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@kilocode/session-ingest-contracts';

export const CALLBACK_WORKSPACE_SESSION_MISMATCH_MESSAGE = 'Callback workspace session mismatch';
export const SESSION_CREATE_INTENT_CONFLICT_MESSAGE = 'session_create_intent_conflict';
export const sessionConflict = (message: string) => new TRPCError({ code: 'CONFLICT', message });
export const operationConflict = () => sessionConflict(OPERATION_KEY_REUSE_MISMATCH_MESSAGE);
export const creationInProgress = () => sessionConflict(CREATION_IN_PROGRESS_MESSAGE);

export const PERMANENT_WORKSPACE_SESSION_CONFLICTS: ReadonlySet<string> = new Set([
  CALLBACK_WORKSPACE_SESSION_MISMATCH_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  SESSION_CREATE_INTENT_CONFLICT_MESSAGE,
]);
export const isPermanentWorkspaceSessionConflict = (error: unknown): boolean =>
  error instanceof TRPCError && PERMANENT_WORKSPACE_SESSION_CONFLICTS.has(error.message);
