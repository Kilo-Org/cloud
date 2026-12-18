import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  PreviewSessionClaimsSchema,
  PreviewSessionIssueResultSchema,
  PreviewSessionOwnerSchema,
  PreviewParentSessionSchema,
  UTS_PREVIEW_PARENT_ISSUED_AT_HEADER,
  UTS_PREVIEW_PARENT_SID_HEADER,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_VERIFY_PATH,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
} from '@kilocode/uts-contracts';
import type { PreviewEntryClaims } from '../auth.js';
import type { PreviewProviderCoordinates } from '../control-plane/sandbox/preview-target.js';
import type { Env } from '../types.js';
import type { UtsSocketRecord } from '../uts-socket-revocation.js';
import { requestUtsLocalCredential } from '../uts-local-credentials.js';
import { previewTargetId, type PreviewHostMatch } from './host.js';

type Answer<T> = { status: 'ok'; value: T } | { status: 'denied' | 'unavailable' };

/**
 * Positive UTS preview-session verifications are cached briefly to coalesce
 * bursts of HTTP requests for the same credential/host/target. WebSocket
 * upgrades bypass the cache (`bypassCache`) so they always hit the live UTS
 * endpoint, and any live denial evicts the cached key so a revoked credential
 * cannot keep authorizing HTTP requests through the remaining TTL window.
 */
export const UTS_PREVIEW_SESSION_VERIFY_TTL_MS = 2_000;
export const UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES = 256;

export type VerifyUtsPreviewSessionOptions = { bypassCache?: boolean };

export async function inspectUtsPreviewEntry(
  env: Env,
  match: PreviewHostMatch,
  ticket: string,
  ctx?: SecretsExecutionContext
): Promise<Answer<PreviewEntryClaims>> {
  const targetId = previewTargetId(match);
  if (targetId === null) return { status: 'denied' };
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    { ticket, target: { targetId, port: match.port } },
    ctx
  );
  if (result.status !== 'ok') return result;
  const owner = PreviewSessionOwnerSchema.safeParse(result.body);
  if (!owner.success) return { status: 'unavailable' };
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      port: match.port,
      ...owner.data,
    },
  };
}

export async function issueUtsPreviewSession(
  env: Env,
  ticket: string,
  host: string,
  claims: PreviewEntryClaims,
  coordinates: PreviewProviderCoordinates,
  ctx?: SecretsExecutionContext
) {
  const targetId = previewTargetId(claims);
  if (targetId === null) return { status: 'denied' } as const;
  const { provider, logicalSandboxId, allocationRef } = coordinates;
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    {
      ticket,
      binding: { targetId, host, port: claims.port, provider, logicalSandboxId, allocationRef },
    },
    ctx
  );
  if (result.status === 'unavailable' && result.dispatched) return { status: 'reopen' } as const;
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionIssueResultSchema.safeParse(result.body);
  return parsed.success
    ? ({ status: 'ok', value: parsed.data } as const)
    : ({ status: 'reopen' } as const);
}

type BoundPreviewClaims = PreviewEntryClaims &
  Pick<PreviewProviderCoordinates, 'logicalSandboxId' | 'allocationRef'> & {
    provider: string;
    /** Verified credential expiry, Unix seconds. */
    expiresAt: number;
    parentSession?: UtsSocketRecord;
  };

type OkVerification = Extract<Answer<BoundPreviewClaims>, { status: 'ok' }>;

type CachedVerification = {
  answer: OkVerification;
  targetId: string | null;
  expiresAtMs: number;
  globalEpoch: number;
  targetEpoch: number;
};

type InflightVerification = {
  promise: Promise<Answer<BoundPreviewClaims>>;
  targetId: string | null;
  globalEpoch: number;
  targetEpoch: number;
  markInvalidated: () => void;
};

const verificationCache = new Map<string, CachedVerification>();
const verificationInflight = new Map<string, InflightVerification>();
let verificationGlobalEpoch = 0;
let verificationUntargetedEpoch = 0;
const verificationTargetEpochs = new Map<string, number>();

function verificationTargetEpoch(targetId: string | null): number {
  return targetId === null
    ? verificationUntargetedEpoch
    : (verificationTargetEpochs.get(targetId) ?? 0);
}

/**
 * Drops cached UTS preview-session verifications. Bumping epochs also blocks any
 * already-in-flight verification from writing stale data back into the cache.
 */
export function invalidateUtsPreviewSessionCache(targetId?: string): void {
  if (targetId === undefined) {
    verificationGlobalEpoch += 1;
    verificationTargetEpochs.clear();
    verificationCache.clear();
    verificationInflight.clear();
    return;
  }
  if (
    !verificationTargetEpochs.has(targetId) &&
    verificationTargetEpochs.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES
  ) {
    verificationGlobalEpoch += 1;
    verificationTargetEpochs.clear();
    verificationCache.clear();
    verificationInflight.clear();
  }
  verificationTargetEpochs.set(targetId, verificationTargetEpoch(targetId) + 1);
  // An entry that cannot be attributed to a target must not survive a targeted
  // invalidation: it may belong to the invalidated target.
  verificationUntargetedEpoch += 1;
  for (const [key, entry] of verificationCache) {
    if (entry.targetId === null || entry.targetId === targetId) verificationCache.delete(key);
  }
  for (const [key, entry] of verificationInflight) {
    if (entry.targetId === null || entry.targetId === targetId) verificationInflight.delete(key);
  }
}

function verificationKey(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  live = false
): string {
  return JSON.stringify({
    environment: env.ENVIRONMENT ?? null,
    credential,
    host,
    targetId: previewTargetId(match),
    port: match.port,
    kind: match.worktreeId !== undefined ? 'worktree' : 'session',
    ...(live ? { live: true } : {}),
  });
}

function cachedVerificationValid(entry: CachedVerification, now: number): boolean {
  return (
    entry.expiresAtMs > now &&
    entry.globalEpoch === verificationGlobalEpoch &&
    entry.targetEpoch === verificationTargetEpoch(entry.targetId)
  );
}

function readCachedVerification(key: string, now: number): OkVerification | undefined {
  const entry = verificationCache.get(key);
  if (entry === undefined) return undefined;
  if (!cachedVerificationValid(entry, now)) {
    verificationCache.delete(key);
    return undefined;
  }
  // Refresh the LRU position.
  verificationCache.delete(key);
  verificationCache.set(key, entry);
  return entry.answer;
}

function evictCachedVerification(key: string): void {
  verificationCache.delete(key);
  const inflight = verificationInflight.get(key);
  if (inflight !== undefined) {
    inflight.markInvalidated();
    verificationInflight.delete(key);
  }
}

function writeCachedVerification(
  key: string,
  targetId: string | null,
  answer: OkVerification,
  captured: { globalEpoch: number; targetEpoch: number }
): void {
  if (
    captured.globalEpoch !== verificationGlobalEpoch ||
    captured.targetEpoch !== verificationTargetEpoch(targetId)
  ) {
    return;
  }
  const now = Date.now();
  const expiry = Math.min(now + UTS_PREVIEW_SESSION_VERIFY_TTL_MS, answer.value.expiresAt * 1000);
  if (expiry <= now) return;
  for (const [cachedKey, entry] of verificationCache) {
    if (!cachedVerificationValid(entry, now)) verificationCache.delete(cachedKey);
  }
  verificationCache.delete(key);
  while (verificationCache.size >= UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES) {
    const oldest = verificationCache.keys().next().value;
    if (oldest === undefined) break;
    verificationCache.delete(oldest);
  }
  verificationCache.set(key, {
    answer,
    targetId,
    expiresAtMs: expiry,
    ...captured,
  });
}

async function verifyUtsPreviewSessionLive(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  ctx?: SecretsExecutionContext
): Promise<Answer<BoundPreviewClaims>> {
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_VERIFY_PATH,
    UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    { credential, host },
    ctx
  );
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionClaimsSchema.safeParse(result.body);
  if (!parsed.success) return { status: 'unavailable' };
  const { userId, organizationId, targetId, port, provider, logicalSandboxId, allocationRef } =
    parsed.data;
  if (
    parsed.data.host !== host ||
    targetId !== previewTargetId(match) ||
    port !== match.port ||
    parsed.data.expiresAt * 1000 <= Date.now()
  ) {
    return { status: 'denied' };
  }
  const sid = result.headers?.get(UTS_PREVIEW_PARENT_SID_HEADER) ?? null;
  const issuedAt = result.headers?.get(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER) ?? null;
  const parent =
    sid === null && issuedAt === null
      ? undefined
      : PreviewParentSessionSchema.safeParse({ sub: userId, sid, issuedAt: Number(issuedAt) });
  if (parent?.success === false) return { status: 'unavailable' };
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      userId,
      ...(organizationId === undefined ? {} : { organizationId }),
      port,
      provider,
      logicalSandboxId,
      allocationRef,
      expiresAt: parsed.data.expiresAt,
      parentSession: parent?.success ? parent.data : undefined,
    },
  };
}

export async function verifyUtsPreviewSession(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  ctx?: SecretsExecutionContext,
  options?: VerifyUtsPreviewSessionOptions
): Promise<Answer<BoundPreviewClaims>> {
  const bypassCache = options?.bypassCache === true;
  const key = verificationKey(env, credential, host, match);
  if (!bypassCache) {
    const cached = readCachedVerification(key, Date.now());
    if (cached !== undefined) return cached;
  }
  // Live rechecks coalesce with other live rechecks for the same key, but stay separate from
  // cacheable requests so a live recheck cannot inherit an older in-flight answer.
  const inflightKey = bypassCache ? verificationKey(env, credential, host, match, true) : key;
  const existing = verificationInflight.get(inflightKey);
  if (existing !== undefined) return existing.promise;
  const targetId = previewTargetId(match);
  const captured = {
    globalEpoch: verificationGlobalEpoch,
    targetEpoch: verificationTargetEpoch(targetId),
  };
  let created = verifyUtsPreviewSessionLive(env, credential, host, match, ctx);
  const invalidation = { invalidated: false };
  if (bypassCache) {
    created = created.then(result => {
      if (result.status === 'denied') evictCachedVerification(key);
      return result;
    });
  } else {
    created = created.then(result => {
      if (result.status === 'ok') {
        if (!invalidation.invalidated) {
          writeCachedVerification(key, targetId, result, captured);
        }
      } else if (result.status === 'denied') {
        evictCachedVerification(key);
      }
      return result;
    });
  }
  const entry: InflightVerification = {
    promise: created,
    targetId,
    ...captured,
    markInvalidated: () => {
      invalidation.invalidated = true;
    },
  };
  verificationInflight.set(inflightKey, entry);
  created
    .finally(() => {
      if (verificationInflight.get(inflightKey) === entry) verificationInflight.delete(inflightKey);
    })
    .catch(() => {});
  return created;
}
