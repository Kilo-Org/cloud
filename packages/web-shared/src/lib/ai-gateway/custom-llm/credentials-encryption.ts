import { createHash } from 'node:crypto';
import {
  CustomLlmCredentialsSchema,
  type CustomLlmCredentials,
  type CustomLlmCredentialsEnvelope,
} from '@kilocode/db/schema-types';
import type { ByokKmsContext } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-context';
import { encryptByokForStorage } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import { readKmsCredential } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';

/** The `provider_id` custom LLM data keys are bound to in the KMS encryption context. */
export const CUSTOM_LLM_KMS_PROVIDER_ID = 'custom-llm';

/** Custom LLMs are Kilo's own upstream credentials, so their data keys belong to the Kilo org. */
function customLlmKmsContext(keyId: string): ByokKmsContext {
  return {
    key_id: keyId,
    owner_type: 'organization',
    owner_id: KILO_ORGANIZATION_ID,
    provider_id: CUSTOM_LLM_KMS_PROVIDER_ID,
  };
}

export async function encryptCustomLlmCredentials({
  credentials,
  actorUserId,
}: {
  credentials: CustomLlmCredentials;
  actorUserId: string;
}): Promise<CustomLlmCredentialsEnvelope> {
  const keyId = crypto.randomUUID();
  const envelope = await encryptByokForStorage({
    apiKey: JSON.stringify(credentials),
    context: customLlmKmsContext(keyId),
    actorUserId,
  });
  return { ...envelope, key_id: keyId };
}

/**
 * A read of a custom LLM's stored credentials. `invalid`: the row holds no envelope, or its payload
 * is not valid credentials JSON. `unreadable`: the KMS service did not open it, such as during an
 * outage; the cause is kept for reporting and never carries the plaintext.
 */
export type CustomLlmCredentialsRead =
  | { kind: 'credentials'; credentials: CustomLlmCredentials }
  | { kind: 'invalid' }
  | { kind: 'unreadable'; cause: unknown };

/** Parsed credentials are immutable per envelope; bound both age and instance memory. */
export const CUSTOM_LLM_CREDENTIALS_CACHE_TTL_MS = 60_000;
export const CUSTOM_LLM_CREDENTIALS_CACHE_MAX_ENTRIES = 128;

type CachedCredentials = {
  credentials: CustomLlmCredentials;
  expiresAt: number;
};

const credentialsCache = new Map<string, CachedCredentials>();
const credentialsInFlight = new Map<string, Promise<CustomLlmCredentialsRead>>();
let cacheGeneration = 0;

/**
 * Hashes every envelope field that determines the decrypted payload, so rotated or tampered
 * envelopes never read another envelope's cached credentials.
 */
function credentialsCacheKey(envelope: CustomLlmCredentialsEnvelope): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        key_id: envelope.key_id,
        kms_key_id: envelope.kms_key_id,
        kms_key_version: envelope.kms_key_version,
        wrapped_dek: envelope.wrapped_dek,
        algorithm: envelope.algorithm,
        envelope_version: envelope.envelope_version,
        encrypted_data: {
          iv: envelope.encrypted_data.iv,
          data: envelope.encrypted_data.data,
          authTag: envelope.encrypted_data.authTag,
        },
      })
    )
    .digest('hex');
}

async function loadCustomLlmCredentials(
  envelope: CustomLlmCredentialsEnvelope
): Promise<CustomLlmCredentialsRead> {
  const read = await readKmsCredential(envelope, ({ key_id }) => customLlmKmsContext(key_id));
  if (read.kind === 'unreadable') return read;
  if (read.kind === 'absent') return { kind: 'invalid' };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(read.plaintext);
  } catch {
    return { kind: 'invalid' };
  }
  const credentials = CustomLlmCredentialsSchema.safeParse(parsedJson).data;
  return credentials ? { kind: 'credentials', credentials } : { kind: 'invalid' };
}

/**
 * Drops cached credentials for one envelope, or every envelope when omitted. In-flight loads
 * started before this call are not allowed to repopulate the cache.
 */
export function invalidateCustomLlmCredentialsCache(envelope?: CustomLlmCredentialsEnvelope): void {
  cacheGeneration += 1;
  if (envelope === undefined) {
    credentialsCache.clear();
    credentialsInFlight.clear();
    return;
  }
  let key: string;
  try {
    key = credentialsCacheKey(envelope);
  } catch {
    // A malformed envelope is never cached under a key, so there is nothing to drop.
    return;
  }
  credentialsCache.delete(key);
  credentialsInFlight.delete(key);
}

/** Reads a custom LLM's stored credentials, reporting a KMS failure as a value instead of throwing. */
export async function readCustomLlmCredentials(
  envelope: CustomLlmCredentialsEnvelope | null
): Promise<CustomLlmCredentialsRead> {
  if (envelope === null) return { kind: 'invalid' };

  let key: string;
  try {
    key = credentialsCacheKey(envelope);
  } catch (cause) {
    // The JSONB column is not runtime-typed, so a malformed row must read as unreadable
    // instead of throwing a TypeError on every request.
    return { kind: 'unreadable', cause };
  }
  const now = Date.now();
  const cached = credentialsCache.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      // Re-inserting marks this entry as the most recently used.
      credentialsCache.delete(key);
      credentialsCache.set(key, cached);
      return { kind: 'credentials', credentials: cached.credentials };
    }
    credentialsCache.delete(key);
  }

  const inFlight = credentialsInFlight.get(key);
  if (inFlight) return inFlight;

  const startGeneration = cacheGeneration;
  const load = loadCustomLlmCredentials(envelope)
    .then(read => {
      if (read.kind === 'credentials' && startGeneration === cacheGeneration) {
        credentialsCache.set(key, {
          credentials: read.credentials,
          expiresAt: Date.now() + CUSTOM_LLM_CREDENTIALS_CACHE_TTL_MS,
        });
        while (credentialsCache.size > CUSTOM_LLM_CREDENTIALS_CACHE_MAX_ENTRIES) {
          const oldestKey = credentialsCache.keys().next().value;
          if (oldestKey === undefined) break;
          credentialsCache.delete(oldestKey);
        }
      }
      return read;
    })
    .finally(() => {
      if (credentialsInFlight.get(key) === load) credentialsInFlight.delete(key);
    });
  credentialsInFlight.set(key, load);
  return load;
}

/** Null when the decrypted payload is not valid credentials JSON; a KMS failure throws. */
export async function decryptCustomLlmCredentials(
  envelope: CustomLlmCredentialsEnvelope
): Promise<CustomLlmCredentials | null> {
  const read = await readCustomLlmCredentials(envelope);
  if (read.kind === 'unreadable') throw read.cause;
  return read.kind === 'credentials' ? read.credentials : null;
}
