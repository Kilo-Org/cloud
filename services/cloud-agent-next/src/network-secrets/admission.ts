import { createHash, createPrivateKey, type KeyObject } from 'node:crypto';
import {
  aadBoundGcpKmsEnvelopeSchema,
  assertEncryptedEnvelope,
  decryptEnvelopeDek,
  decryptEnvelopeWithDek,
  EncryptionConfigurationError,
  EncryptionFormatError,
  GcpKmsFormatError,
  mapWithKmsConcurrency,
  timingSafeEqual,
  type EncryptedEnvelope,
} from '@kilocode/encryption';
import {
  assertNetworkSecretDestinations,
  isNetworkSecretAllowedTarget,
  NetworkSecretDestinationError,
} from '@kilocode/worker-utils/network-secrets';
import { ZodError } from 'zod';
import {
  activeCredentialGrants,
  isCredentialAdmissionLive,
  sameCredentialAdmissionAllocation,
  type CredentialAdmissionContext,
  type CredentialAdmissionDenial,
  type CredentialAdmissionDependencies,
  type CredentialAuthority,
  type CredentialIdentityVerification,
} from '../sandbox-control/credential-admission.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import type { SessionCredentialGrant } from '../sandbox-control/session-credentials.js';
import type { NetworkSecretGrant } from './grants.js';
import {
  resolvedNetworkSecretSchema,
  type NetworkSecretBatchResolution,
  type NetworkSecretResolution,
} from './contract.js';
import {
  invalidateCloudAgentKmsDekCacheScope,
  openStoredEnvelope,
  type EnvelopeKeys,
} from '../kms-envelope.js';

export type NetworkSecretAuthority = CredentialAuthority & {
  networkSecrets?: NetworkSecretGrant[];
  kilo?: Pick<SessionCredentialGrant['kilo'], 'targets'>;
  scm?: SessionCredentialGrant['scm'];
  additionalRepositories?: SessionCredentialGrant['additionalRepositories'];
};

/**
 * Builds the synthetic workspace authority used where admission matches live workspace grants
 * instead of a time-bounded session credential grant.
 */
export function createWorkspaceNetworkSecretAuthority(input: {
  userId: string;
  sandboxId: string;
  provider: NetworkSecretAuthority['provider'];
  outboundContainerId: string;
  memberId: string;
  grants: NetworkSecretGrant[];
}): NetworkSecretAuthority {
  return {
    userId: input.userId,
    sandboxId: input.sandboxId,
    provider: input.provider,
    outboundContainerId: input.outboundContainerId,
    preparedAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
    members: [{ sessionId: input.memberId }],
    networkSecrets: input.grants,
  };
}

type NetworkSecretDenial = Extract<NetworkSecretResolution, { type: 'network-denied' }>;

export function networkSecretBatchFailure(error: unknown): NetworkSecretBatchResolution {
  return {
    ok: false,
    retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
  };
}

export const NETWORK_SECRET_DECRYPT_KEY_CACHE_MAX = 8;
export const NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX = 64;
export const NETWORK_SECRET_DECRYPT_CACHE_TTL_MS = 5 * 60 * 1000;
export const NETWORK_SECRET_KMS_VALUE_CACHE_MAX = 128;

type CacheEntry<T> = { value: T; expiresAt: number };
type CachedKey = CacheEntry<KeyObject>;
type CachedDek = CacheEntry<Buffer>;

const privateKeyCache = new Map<string, CachedKey>();
const dekCache = new Map<string, CachedDek>();
/**
 * Opened KMS values, keyed by a digest of every envelope field and the AAD, so another row,
 * AAD or key version always misses. Expiry is checked on read against the caller's clock: a
 * Worker has no `unref()` timer to wipe an entry.
 */
const kmsValueCache = new Map<string, CacheEntry<string>>();

function sweepExpired<T>(
  cache: Map<string, CacheEntry<T>>,
  now: number,
  onEvict?: (entry: CacheEntry<T>) => void
): void {
  for (const [id, entry] of cache) {
    if (entry.expiresAt > now) continue;
    cache.delete(id);
    onEvict?.(entry);
  }
}

function takeCacheEntry<T>(
  cache: Map<string, CacheEntry<T>>,
  id: string,
  now: number,
  onEvict?: (entry: CacheEntry<T>) => void
): CacheEntry<T> | undefined {
  sweepExpired(cache, now, onEvict);
  const entry = cache.get(id);
  if (!entry) return undefined;
  cache.delete(id);
  cache.set(id, entry);
  return entry;
}

function storeCacheEntry<T>(
  cache: Map<string, CacheEntry<T>>,
  id: string,
  value: T,
  now: number,
  expiresAt: number,
  maxEntries: number,
  onEvict?: (entry: CacheEntry<T>) => void
): void {
  sweepExpired(cache, now, onEvict);
  const existing = cache.get(id);
  if (existing) {
    cache.delete(id);
    onEvict?.(existing);
  }
  cache.set(id, { value, expiresAt });
  while (cache.size > maxEntries) {
    const oldestId = cache.keys().next().value;
    if (oldestId === undefined) break;
    const oldest = cache.get(oldestId);
    cache.delete(oldestId);
    if (oldest) onEvict?.(oldest);
  }
}

function zeroDek(entry: CachedDek): void {
  entry.value.fill(0);
}

/** Clears the bounded decryption caches and zeroes any cached DEK buffers. */
export function clearNetworkSecretDecryptCache(): void {
  for (const entry of dekCache.values()) zeroDek(entry);
  dekCache.clear();
  privateKeyCache.clear();
  kmsValueCache.clear();
  invalidateCloudAgentKmsDekCacheScope('cloud-agent-env');
}

type KmsGrantEnvelope = Extract<NetworkSecretGrantEnvelope, { scheme: string }>;
type NetworkSecretGrantEnvelope = Extract<NetworkSecretGrant, { envelope: unknown }>['envelope'];
type EnvelopeNetworkSecretGrant = Extract<NetworkSecretGrant, { envelope: unknown }>;

function kmsValueCacheKey(envelope: KmsGrantEnvelope): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        envelope.scheme,
        envelope.version,
        envelope.kmsKeyVersionName,
        envelope.wrappedDek,
        envelope.iv,
        envelope.tag,
        envelope.ciphertext,
        envelope.aad,
      ])
    )
    .digest('hex');
}

/**
 * Opens one network secret envelope. A legacy envelope uses the cached RSA key and DEK. A KMS
 * envelope opens through Cloud KMS with its row AAD, and the opened value is kept for the cache
 * TTL so repeated outbound requests make one KMS call. Run it outside a serial queue: a KMS call
 * is a network round trip.
 */
export async function openNetworkSecretEnvelope(
  envelope: NetworkSecretGrantEnvelope,
  keys: EnvelopeKeys,
  now: number
): Promise<string> {
  if (!('scheme' in envelope)) {
    return openStoredEnvelope(envelope, keys, (legacy, privateKey) =>
      decryptEnvelopeWithCache(legacy, privateKey, now)
    );
  }
  const parsed = aadBoundGcpKmsEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    throw new GcpKmsFormatError('Invalid KMS network secret envelope');
  }
  const cacheKey = kmsValueCacheKey(parsed.data);
  const cached = takeCacheEntry(kmsValueCache, cacheKey, now);
  if (cached) return cached.value;
  const value = await openStoredEnvelope(parsed.data, keys);
  storeCacheEntry(
    kmsValueCache,
    cacheKey,
    value,
    now,
    now + NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
    NETWORK_SECRET_KMS_VALUE_CACHE_MAX
  );
  return value;
}

function resolvedFrom(secret: NetworkSecretGrant, value: string): NetworkSecretResolution {
  return resolvedNetworkSecretSchema.parse({
    type: 'network',
    key: secret.key,
    allowedHosts: secret.allowedHosts,
    locations: secret.locations,
    value,
  });
}

function decryptEnvelopeWithCache(
  envelope: EncryptedEnvelope,
  privateKeyPem: string,
  now: number
): string {
  if (!privateKeyPem) {
    throw new EncryptionConfigurationError('Private key parameter is required');
  }
  assertEncryptedEnvelope(envelope);
  try {
    const fingerprint = createHash('sha256').update(privateKeyPem).digest('hex');
    let keyEntry = takeCacheEntry(privateKeyCache, fingerprint, now);
    if (!keyEntry) {
      const key = createPrivateKey(privateKeyPem);
      storeCacheEntry(
        privateKeyCache,
        fingerprint,
        key,
        now,
        now + NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
        NETWORK_SECRET_DECRYPT_KEY_CACHE_MAX
      );
      keyEntry = privateKeyCache.get(fingerprint);
      if (!keyEntry) throw new Error('Private key cache unavailable');
    }

    const dekId = `${fingerprint}:${envelope.encryptedDEK}`;
    let dekEntry = takeCacheEntry(dekCache, dekId, now, zeroDek);
    if (!dekEntry) {
      const dek = decryptEnvelopeDek(envelope.encryptedDEK, keyEntry.value);
      storeCacheEntry(
        dekCache,
        dekId,
        dek,
        now,
        now + NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
        NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX,
        zeroDek
      );
      dekEntry = dekCache.get(dekId);
      if (!dekEntry) throw new Error('DEK cache unavailable');
    }

    return decryptEnvelopeWithDek(envelope, dekEntry.value);
  } catch (error) {
    if (error instanceof EncryptionFormatError) throw error;
    if (error instanceof Error) {
      throw new EncryptionConfigurationError(`Decryption failed: ${error.message}`, {
        cause: error,
      });
    }
    throw new EncryptionConfigurationError('Decryption failed with unknown error');
  }
}

/**
 * Finds the secret an alias names in the live grants and checks it for one target. Every provider
 * calls this before it releases a value or a reference, so the host and destination rules have one
 * owner. Returns null when no live grant holds the alias.
 */
export function matchNetworkSecret<G extends NetworkSecretAuthority>(
  grants: readonly G[],
  credential: string,
  excludedUrls: readonly string[],
  targetUrl: string
): { grant: G; secret: NetworkSecretGrant } | NetworkSecretDenial | null {
  for (const grant of grants) {
    for (const secret of grant.networkSecrets ?? []) {
      if (!timingSafeEqual(secret.alias, credential)) continue;
      try {
        assertNetworkSecretDestinations({ [secret.key]: secret }, [
          ...excludedUrls,
          ...Object.values(grant.kilo?.targets ?? {}),
          ...(grant.scm?.gitlab ? [grant.scm.gitlab.instanceOrigin] : []),
          ...(grant.additionalRepositories ?? []).flatMap(entry =>
            entry.scm.gitlab ? [entry.scm.gitlab.instanceOrigin] : []
          ),
        ]);
      } catch (error) {
        if (error instanceof ZodError || error instanceof NetworkSecretDestinationError)
          return { type: 'network-denied', key: secret.key, reason: 'policy_denied' };
        throw error;
      }
      const target = new URL(targetUrl);
      if (!isNetworkSecretAllowedTarget(target, secret.allowedHosts)) {
        return { type: 'network-denied', key: secret.key, reason: 'host_mismatch' };
      }
      return { grant, secret };
    }
  }
  return null;
}

type VerifiedCredentialAdmission<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G>,
> = {
  context: C;
  identity: Extract<CredentialIdentityVerification, { ok: true }>;
};

async function beginCredentialAdmission<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G>,
>(
  deps: CredentialAdmissionDependencies<G, C>
): Promise<VerifiedCredentialAdmission<G, C> | CredentialAdmissionDenial> {
  const context = await deps.serial(deps.readContext);
  if (!isCredentialAdmissionLive(context))
    return { ok: false, status: 403, code: 'allocation_unavailable' };
  const identity = await deps.authenticate(context);
  if (!identity.ok) return identity;
  return { context, identity };
}

async function confirmCredentialAdmission<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G>,
>(
  deps: CredentialAdmissionDependencies<G, C>,
  admission: VerifiedCredentialAdmission<G, C>
): Promise<G[] | null> {
  return deps.serial(async () => {
    const current = await deps.readContext();
    if (
      !sameCredentialAdmissionAllocation(current, admission.context) ||
      !admission.identity.isCurrent()
    ) {
      return null;
    }
    return activeCredentialGrants(current, (deps.now ?? Date.now)(), deps.grantAdmitted);
  });
}

/**
 * The Cloudflare container path: the Worker decrypts the envelope for one outbound request. Both
 * legacy RSA and KMS envelopes open after an initial admission read, then a serialized
 * confirmation re-reads and confirms the same live grant still holds the same envelope before the
 * value is released.
 */
export async function admitNetworkSecretCredential<
  G extends NetworkSecretAuthority,
  C extends CredentialAdmissionContext<G>,
>(
  credential: string,
  deps: CredentialAdmissionDependencies<G, C>,
  keys: EnvelopeKeys,
  excludedUrls: readonly string[],
  targetUrl: string
): Promise<NetworkSecretResolution | null> {
  const alias = parseControlPlaneCredential(credential);
  if (alias?.purpose !== 'secret') return null;
  const now = deps.now ?? Date.now;
  const matchLive = (
    context: C,
    grants: G[]
  ): { secret: NetworkSecretGrant } | NetworkSecretDenial | null => {
    if (context.provider !== 'cloudflare-containers' || alias.sandboxId !== context.sandboxId)
      return null;
    const match = matchNetworkSecret(grants, credential, excludedUrls, targetUrl);
    if (match === null || 'type' in match) return match;
    return 'envelope' in match.secret ? { secret: match.secret } : null;
  };
  const admission = await beginCredentialAdmission(deps);
  if (!('context' in admission)) return null;
  const match = matchLive(
    admission.context,
    activeCredentialGrants(admission.context, now(), deps.grantAdmitted)
  );
  if (match === null || 'type' in match) return match;
  const pending = match.secret;
  if (!('envelope' in pending)) return null;
  const value = await openNetworkSecretEnvelope(pending.envelope, keys, now());
  // The grant may have expired, been revoked or been replaced while the envelope opened.
  const currentGrants = await confirmCredentialAdmission(deps, admission);
  if (currentGrants === null) return null;
  const confirmed = matchLive(admission.context, currentGrants);
  if (confirmed === null || 'type' in confirmed) return confirmed;
  return 'envelope' in confirmed.secret &&
    confirmed.secret.key === pending.key &&
    JSON.stringify(confirmed.secret.envelope) === JSON.stringify(pending.envelope)
    ? resolvedFrom(confirmed.secret, value)
    : null;
}

/**
 * The batched Cloudflare container path: one admission pair resolves every presented alias
 * against the same live grants, opens matched envelopes concurrently outside the serial queue,
 * and confirms each pending grant still holds the same envelope before release.
 */
export async function admitNetworkSecretCredentials<
  G extends NetworkSecretAuthority,
  C extends CredentialAdmissionContext<G>,
>(
  credentials: readonly string[],
  deps: CredentialAdmissionDependencies<G, C>,
  keys: EnvelopeKeys,
  excludedUrls: readonly string[],
  targetUrl: string
): Promise<NetworkSecretBatchResolution[]> {
  const outcomes: (NetworkSecretBatchResolution | undefined)[] = new Array<
    NetworkSecretBatchResolution | undefined
  >(credentials.length);
  const candidates: { index: number; credential: string; sandboxId: string }[] = [];
  for (const [index, credential] of credentials.entries()) {
    const alias = parseControlPlaneCredential(credential);
    if (alias?.purpose !== 'secret') {
      outcomes[index] = { ok: true, result: null };
      continue;
    }
    candidates.push({ index, credential, sandboxId: alias.sandboxId });
  }
  if (candidates.length === 0) return outcomes as NetworkSecretBatchResolution[];
  type FirstMatchOutcome =
    | { type: 'final'; result: NetworkSecretResolution | null }
    | { type: 'pending'; secret: EnvelopeNetworkSecretGrant }
    | { type: 'error'; error: unknown };
  type ConfirmMatchOutcome =
    | { ok: true; result: NetworkSecretResolution | null }
    | { ok: false; error: unknown };
  const now = deps.now ?? Date.now;
  const matchLive = (
    context: C,
    grants: G[] | null,
    candidate: { credential: string; sandboxId: string }
  ):
    | { type: 'final'; result: NetworkSecretResolution | null }
    | { type: 'pending'; secret: EnvelopeNetworkSecretGrant } => {
    if (context.provider !== 'cloudflare-containers' || candidate.sandboxId !== context.sandboxId) {
      return { type: 'final', result: null };
    }
    const match = matchNetworkSecret(grants ?? [], candidate.credential, excludedUrls, targetUrl);
    if (match === null || 'type' in match) return { type: 'final', result: match };
    if (!('envelope' in match.secret)) return { type: 'final', result: null };
    return { type: 'pending', secret: match.secret };
  };
  const admission = await beginCredentialAdmission(deps);
  if (!('context' in admission)) {
    for (const candidate of candidates) {
      outcomes[candidate.index] = { ok: true, result: null };
    }
    return outcomes as NetworkSecretBatchResolution[];
  }
  const grants = activeCredentialGrants(admission.context, now(), deps.grantAdmitted);
  const first = candidates.map((candidate): FirstMatchOutcome => {
    try {
      return matchLive(admission.context, grants, candidate);
    } catch (error) {
      return { type: 'error', error };
    }
  });
  const pending: {
    index: number;
    credential: string;
    sandboxId: string;
    secret: EnvelopeNetworkSecretGrant;
  }[] = [];
  for (const [offset, candidate] of candidates.entries()) {
    const outcome = first[offset];
    if (outcome === undefined) {
      outcomes[candidate.index] = { ok: false, retryable: false };
    } else if (outcome.type === 'error') {
      outcomes[candidate.index] = networkSecretBatchFailure(outcome.error);
    } else if (outcome.type === 'final') {
      outcomes[candidate.index] = { ok: true, result: outcome.result };
    } else {
      pending.push({ ...candidate, secret: outcome.secret });
    }
  }
  if (pending.length === 0) return outcomes as NetworkSecretBatchResolution[];
  const opened = await mapWithKmsConcurrency(pending, async entry => {
    try {
      return {
        entry,
        ok: true as const,
        value: await openNetworkSecretEnvelope(entry.secret.envelope, keys, now()),
      };
    } catch (error) {
      return { entry, ok: false as const, error };
    }
  });
  const toConfirm: { entry: (typeof pending)[number]; value: string }[] = [];
  for (const outcome of opened) {
    if (!outcome.ok) {
      outcomes[outcome.entry.index] = networkSecretBatchFailure(outcome.error);
      continue;
    }
    toConfirm.push({ entry: outcome.entry, value: outcome.value });
  }
  if (toConfirm.length === 0) return outcomes as NetworkSecretBatchResolution[];
  const currentGrants = await confirmCredentialAdmission(deps, admission);
  if (currentGrants === null) {
    for (const { entry } of toConfirm) {
      outcomes[entry.index] = { ok: true, result: null };
    }
    return outcomes as NetworkSecretBatchResolution[];
  }
  const confirmed = toConfirm.map(({ entry, value }): ConfirmMatchOutcome => {
    try {
      const live = matchLive(admission.context, currentGrants, entry);
      if (live.type === 'final') return { ok: true, result: live.result };
      return {
        ok: true,
        result:
          'envelope' in live.secret &&
          live.secret.key === entry.secret.key &&
          JSON.stringify(live.secret.envelope) === JSON.stringify(entry.secret.envelope)
            ? resolvedFrom(live.secret, value)
            : null,
      };
    } catch (error) {
      return { ok: false, error };
    }
  });
  for (const [offset, { entry }] of toConfirm.entries()) {
    const outcome = confirmed[offset];
    if (outcome === undefined || !outcome.ok) {
      outcomes[entry.index] = networkSecretBatchFailure(
        outcome === undefined ? undefined : outcome.error
      );
    } else {
      outcomes[entry.index] = { ok: true, result: outcome.result ?? null };
    }
  }
  return outcomes as NetworkSecretBatchResolution[];
}
