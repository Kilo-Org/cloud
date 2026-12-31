import { readTrpcErrorField } from '@/lib/trpc-error';

/** A profile-section save refusal: the cap, an editor's conflict kind, or any other refusal. */
export type ProfileSaveFailure<ConflictKind extends string = never> =
  | { readonly kind: 'limit' }
  | { readonly kind: 'refused' }
  | { readonly kind: ConflictKind };

export type McpSaveFailure = ProfileSaveFailure<'name-conflict'>;
export type AgentSaveFailure = ProfileSaveFailure<'slug-conflict'>;
export type KiloCommandSaveFailure = ProfileSaveFailure<'name-conflict'>;

/**
 * A tRPC save error is the editor's conflict on CONFLICT, the cap on a create
 * PRECONDITION_FAILED, and a generic refusal otherwise.
 */
export function classifyProfileSaveFailure<ConflictKind extends string = never>(
  error: unknown,
  create: boolean,
  conflictKind?: ConflictKind
): ProfileSaveFailure<ConflictKind> {
  const code = readTrpcErrorField(error, 'code');
  if (conflictKind !== undefined && code === 'CONFLICT') {
    return { kind: conflictKind };
  }
  if (create && code === 'PRECONDITION_FAILED') {
    return { kind: 'limit' };
  }
  return { kind: 'refused' };
}
