import { createHash, createPrivateKey, type KeyObject } from 'node:crypto';
import {
  assertEncryptedEnvelope,
  decryptEnvelopeDek,
  decryptEnvelopeWithDek,
  EncryptionConfigurationError,
  EncryptionFormatError,
  timingSafeEqual,
  type EncryptedEnvelope,
} from '@kilocode/encryption';
import {
  assertNetworkSecretDestinations,
  NetworkSecretDestinationError,
} from '@kilocode/worker-utils/network-secrets';
import { ZodError } from 'zod';
import {
  withCredentialAdmission,
  type CredentialAuthority,
  type CredentialAdmissionContext,
  type CredentialAdmissionDependencies,
} from '../sandbox-control/credential-admission.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import type { SessionCredentialGrant } from '../sandbox-control/session-credentials.js';
import type { NetworkSecretGrant } from './grants.js';
import { resolvedNetworkSecretSchema, type NetworkSecretResolution } from './contract.js';
import { openStoredEnvelope, type EnvelopeKeys } from '../kms-envelope.js';

export type NetworkSecretAuthority = CredentialAuthority & {
  networkSecrets?: NetworkSecretGrant[];
  kilo?: Pick<SessionCredentialGrant['kilo'], 'targets'>;
  scm?: SessionCredentialGrant['scm'];
  additionalRepositories?: SessionCredentialGrant['additionalRepositories'];
};

type NetworkSecretDenial = Extract<NetworkSecretResolution, { type: 'network-denied' }>;

export const NETWORK_SECRET_DECRYPT_KEY_CACHE_MAX = 8;
export const NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX = 64;
export const NETWORK_SECRET_DECRYPT_CACHE_TTL_MS = 5 * 60 * 1000;

type CacheEntry<T> = { value: T; expiresAt: number };
type CachedKey = CacheEntry<KeyObject>;
type CachedDek = CacheEntry<Buffer>;

const privateKeyCache = new Map<string, CachedKey>();
const dekCache = new Map<string, CachedDek>();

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
      if (
        target.protocol !== 'https:' ||
        target.port !== '' ||
        target.username ||
        target.password ||
        !secret.allowedHosts.includes(target.hostname)
      ) {
        return { type: 'network-denied', key: secret.key, reason: 'host_mismatch' };
      }
      return { grant, secret };
    }
  }
  return null;
}

/**
 * The Cloudflare container path: the Worker decrypts the envelope for one outbound request. A
 * legacy envelope uses the cached RSA path; a KMS envelope opens through Cloud KMS with its row AAD.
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
  const result = await withCredentialAdmission(
    deps,
    async (context, currentGrants): Promise<NetworkSecretResolution | null> => {
      if (context.provider !== 'cloudflare-containers' || alias.sandboxId !== context.sandboxId)
        return null;
      const match = matchNetworkSecret(
        (await currentGrants()) ?? [],
        credential,
        excludedUrls,
        targetUrl
      );
      if (match === null || 'type' in match) return match;
      const { secret } = match;
      if (!('envelope' in secret)) return null;
      const now = (deps.now ?? Date.now)();
      const value = await openStoredEnvelope(secret.envelope, keys, (envelope, privateKey) =>
        decryptEnvelopeWithCache(envelope, privateKey, now)
      );
      return resolvedNetworkSecretSchema.parse({
        type: 'network',
        key: secret.key,
        allowedHosts: secret.allowedHosts,
        locations: secret.locations,
        value,
      });
    }
  );
  return result && 'type' in result ? result : null;
}
