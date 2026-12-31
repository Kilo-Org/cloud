import { readTrpcErrorField } from '@/lib/trpc-error';

/** A profile-section save refusal: cap, name/slug conflict, or generic. */
export type ProfileSaveRefusal<ConflictKind extends string> =
  | { readonly kind: 'limit' }
  | { readonly kind: ConflictKind }
  | { readonly kind: 'refused' };

/** Maps a tRPC save error to the editor's refusal; only creates hit the cap. */
export function classifyProfileSaveRefusal<ConflictKind extends string>(
  error: unknown,
  isCreate: boolean,
  conflict: ConflictKind
): ProfileSaveRefusal<ConflictKind> {
  const code = readTrpcErrorField(error, 'code');
  if (code === 'CONFLICT') {
    return { kind: conflict };
  }
  if (isCreate && code === 'PRECONDITION_FAILED') {
    return { kind: 'limit' };
  }
  return { kind: 'refused' };
}
