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

export type ProfileSaveRefusalStatus = { message: string | null; tone: 'warn' | 'error' };

/** Maps a refusal to the sheet's refusal line; conflicts and no refusal show nothing. */
export function profileSaveRefusalStatus<ConflictKind extends string>(
  saveFailure: ProfileSaveRefusal<ConflictKind> | null | undefined,
  copy: { readonly limit: string; readonly saveFailed: string }
): ProfileSaveRefusalStatus {
  if (saveFailure?.kind === 'limit') {
    return { message: copy.limit, tone: 'warn' };
  }
  if (saveFailure?.kind === 'refused') {
    return { message: copy.saveFailed, tone: 'error' };
  }
  return { message: null, tone: 'error' };
}
