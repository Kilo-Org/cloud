/**
 * In-memory cache of successful artifact mirror disk verifications.
 *
 * Reconciliation lists a session folder to confirm the stored files are still
 * on disk. An unchanged session whose folder was just verified does not need to
 * be listed again on every sync, so its verification is remembered for a short,
 * non-sliding window. Every entry is scoped to the user, auth epoch, filesystem
 * resolver, session folder URI, session revision, and exact stored file ids.
 *
 * The cache is bounded by session count. It is cleared whenever the mirror is
 * cleared or mutated, the account changes, or sync state is reset; a stale
 * in-flight run cannot repopulate it because writes carry the generation they
 * observed.
 */

import { type Directory } from 'expo-file-system';

/** How long a successful disk verification may be reused. */
export const ARTIFACT_MIRROR_VERIFICATION_TTL_MS = 15 * 60 * 1000;

/** Matches the mirror's session-page bound (`MIRROR_SESSION_LIMIT`). */
export const MAX_CACHED_MIRROR_SESSIONS = 50;

type StoredVerification = {
  /** When the directory listing that proved the files present happened. */
  verifiedAt: number;
};

export type MirrorVerificationContext = {
  generation: number;
  epoch: number;
  resolverId: number;
  userId: string;
};

/** Filesystem resolver function shape; its identity survives WeakMap keys. */
export type MirrorResolver = (sessionId: string) => Directory | null;

/** Observed session folder, revision, and files a verification is bound to. */
export type MirrorVerificationObservation = {
  directoryUri: string;
  fileIds: readonly string[];
  updatedAt: string;
};

/** Input for recording one successful verification. */
export type RememberMirrorVerificationOptions = {
  generation: number;
  key: string;
  maxEntries?: number;
  verifiedAt: number;
};

const verifications = new Map<string, StoredVerification>();
const resolverIds = new WeakMap<MirrorResolver, number>();
let nextResolverId = 1;
let cacheGeneration = 0;

/** Stable identity for a filesystem resolver function, so swapping it misses. */
export function mirrorResolverIdentity(resolver: MirrorResolver): number {
  const existing = resolverIds.get(resolver);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextResolverId;
  nextResolverId += 1;
  resolverIds.set(resolver, id);
  return id;
}

/** Generation a run must still observe when committing a verification. */
export function currentMirrorVerificationGeneration(): number {
  return cacheGeneration;
}

/** Drop every cached verification and fence stale in-flight commits. */
export function clearMirrorVerifications(): void {
  cacheGeneration += 1;
  verifications.clear();
}

/** Key prefix shared by every verification of one session in one context. */
export function mirrorVerificationSessionPrefix(
  context: MirrorVerificationContext,
  sessionId: string
): string {
  return `${JSON.stringify([context.userId, context.epoch, context.resolverId, sessionId])}|`;
}

/** Key binding a verification to its observed folder, revision, and file ids. */
export function mirrorVerificationKey(
  context: MirrorVerificationContext,
  sessionId: string,
  observation: MirrorVerificationObservation
): string {
  return `${mirrorVerificationSessionPrefix(context, sessionId)}${JSON.stringify([
    observation.directoryUri,
    observation.updatedAt,
    observation.fileIds,
  ])}`;
}

/**
 * Whether the exact verification was already recorded and is still inside its
 * non-sliding TTL. A backwards clock jump invalidates the entry instead of
 * extending it.
 */
export function hasFreshMirrorVerification(key: string, now: number): boolean {
  const entry = verifications.get(key);
  if (entry === undefined) {
    return false;
  }
  if (now < entry.verifiedAt || now - entry.verifiedAt >= ARTIFACT_MIRROR_VERIFICATION_TTL_MS) {
    verifications.delete(key);
    return false;
  }
  return true;
}

/**
 * Remember a fresh successful verification. A later hit never refreshes the
 * original deadline, and a run whose generation was cleared cannot write.
 */
export function rememberMirrorVerification({
  generation,
  key,
  maxEntries = MAX_CACHED_MIRROR_SESSIONS,
  verifiedAt,
}: RememberMirrorVerificationOptions): void {
  if (generation !== cacheGeneration) {
    return;
  }
  const existing = verifications.get(key);
  if (existing !== undefined) {
    if (existing.verifiedAt <= verifiedAt) {
      return;
    }
    verifications.delete(key);
  }
  verifications.set(key, { verifiedAt });
  while (verifications.size > maxEntries) {
    const oldest = verifications.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    verifications.delete(oldest);
  }
}

/** Forget the verifications under one session's key prefix. */
export function forgetMirrorVerifications(prefix: string): void {
  for (const key of verifications.keys()) {
    if (key.startsWith(prefix)) {
      verifications.delete(key);
    }
  }
}
