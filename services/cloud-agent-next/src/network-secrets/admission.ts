import {
  constants,
  createDecipheriv,
  createHash,
  createPrivateKey,
  privateDecrypt,
  type KeyObject,
} from 'node:crypto';
import {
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

function takeCacheEntry<T>(
  cache: Map<string, CacheEntry<T>>,
  id: string,
  now: number,
  onEvict?: (entry: CacheEntry<T>) => void
): CacheEntry<T> | undefined {
  const entry = cache.get(id);
  if (!entry) return undefined;
  cache.delete(id);
  if (entry.expiresAt <= now) {
    onEvict?.(entry);
    return undefined;
  }
  cache.set(id, entry);
  return entry;
}

function storeCacheEntry<T>(
  cache: Map<string, CacheEntry<T>>,
  id: string,
  value: T,
  expiresAt: number,
  maxEntries: number,
  onEvict?: (entry: CacheEntry<T>) => void
): void {
  cache.delete(id);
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

function assertEnvelope(value: unknown): asserts value is EncryptedEnvelope {
  if (value === null || typeof value !== 'object') {
    throw new EncryptionFormatError('Invalid envelope: must be an object');
  }
  const envelope = value as Record<string, unknown>;
  if (envelope.algorithm !== 'rsa-aes-256-gcm') {
    throw new EncryptionFormatError(
      `Unsupported algorithm: ${String(envelope.algorithm)}. Expected: rsa-aes-256-gcm`
    );
  }
  if (envelope.version !== 1) {
    throw new EncryptionFormatError(
      `Unsupported version: ${String(envelope.version)}. Expected: 1`
    );
  }
  if (
    typeof envelope.encryptedData !== 'string' ||
    envelope.encryptedData.length === 0 ||
    typeof envelope.encryptedDEK !== 'string' ||
    envelope.encryptedDEK.length === 0
  ) {
    throw new EncryptionFormatError('Invalid envelope: missing encryptedData or encryptedDEK');
  }
}

function decryptEnvelopeWithCache(
  envelope: EncryptedEnvelope,
  privateKeyPem: string,
  now: number
): string {
  if (!privateKeyPem) {
    throw new EncryptionConfigurationError('Private key parameter is required');
  }
  assertEnvelope(envelope);
  try {
    const fingerprint = createHash('sha256').update(privateKeyPem).digest('hex');
    let keyEntry = takeCacheEntry(privateKeyCache, fingerprint, now);
    if (!keyEntry) {
      const key = createPrivateKey(privateKeyPem);
      storeCacheEntry(
        privateKeyCache,
        fingerprint,
        key,
        now + NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
        NETWORK_SECRET_DECRYPT_KEY_CACHE_MAX
      );
      keyEntry = privateKeyCache.get(fingerprint);
      if (!keyEntry) throw new Error('Private key cache unavailable');
    }

    const dekId = `${fingerprint}:${envelope.encryptedDEK}`;
    let dekEntry = takeCacheEntry(dekCache, dekId, now, zeroDek);
    if (!dekEntry) {
      const dek = privateDecrypt(
        {
          key: keyEntry.value,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        Buffer.from(envelope.encryptedDEK, 'base64')
      );
      storeCacheEntry(
        dekCache,
        dekId,
        dek,
        now + NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
        NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX,
        zeroDek
      );
      dekEntry = dekCache.get(dekId);
      if (!dekEntry) throw new Error('DEK cache unavailable');
    }

    const encryptedDataBuffer = Buffer.from(envelope.encryptedData, 'base64');
    if (encryptedDataBuffer.length < 32) {
      throw new EncryptionFormatError('Invalid encrypted data: too short');
    }
    const iv = encryptedDataBuffer.subarray(0, 16);
    const authTag = encryptedDataBuffer.subarray(encryptedDataBuffer.length - 16);
    const encryptedData = encryptedDataBuffer.subarray(16, encryptedDataBuffer.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', dekEntry.value, iv);
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encryptedData, undefined, 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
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

/** The Cloudflare container path: the Worker decrypts the envelope for one outbound request. */
export async function admitNetworkSecretCredential<
  G extends NetworkSecretAuthority,
  C extends CredentialAdmissionContext<G>,
>(
  credential: string,
  deps: CredentialAdmissionDependencies<G, C>,
  privateKey: string | undefined,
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
      if (!privateKey) throw new Error('Network secret encryption key unavailable');
      const value = decryptEnvelopeWithCache(secret.envelope, privateKey, (deps.now ?? Date.now)());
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
