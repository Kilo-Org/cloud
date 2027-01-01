import { Buffer } from 'node:buffer';
import {
  CLOUD_AGENT_SESSION_SYNC_ORIGIN,
  RUNTIME_PROXY_ORIGIN_HEADER,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import {
  readCloudAgentNextSecret,
  secretReadFailure,
  secretsSource,
  type CloudAgentNextSecretsEnv,
} from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { logger } from './logger.js';
import {
  isLocalFacadeUrl,
  runtimeCredentialProxyFacadeBaseUrl,
} from './runtime-credential-proxy.js';

/**
 * Proof that a runtime credential proxy request left through the egress of the
 * sandbox that owns its handle. The platform adds it outside the sandbox: the
 * Cloudflare Containers outbound handler sets it. Sandbox processes never see
 * the value, so a handle copied out of a sandbox cannot be used from elsewhere.
 */
export { RUNTIME_PROXY_ORIGIN_HEADER };

const PROOF_CONTEXT = 'kilo-runtime-proxy-origin:v1:';
const encoder = new TextEncoder();
/** A proof is an unpadded base64url HMAC-SHA256 (32 bytes). */
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const FACADE_DESCRIPTOR_CACHE_MAX_ENTRIES = 16;
const FACADE_DESCRIPTOR_CACHE_TTL_MS = 5 * 60 * 1000;
const SECRET_FINGERPRINT_CACHE_MAX_ENTRIES = 16;
const SECRET_FINGERPRINT_CACHE_TTL_MS = 5 * 60 * 1000;
const ORIGIN_HMAC_KEY_CACHE_MAX_ENTRIES = 16;
const ORIGIN_HMAC_KEY_CACHE_TTL_MS = 5 * 60 * 1000;
const ORIGIN_PROOF_CACHE_MAX_ENTRIES = 1024;
const ORIGIN_PROOF_CACHE_TTL_MS = 5 * 60 * 1000;

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface FacadeDescriptor {
  origin: string;
  apiPathnamePrefix: string;
  isLocalHttp: boolean;
}

const facadeDescriptorCache = new Map<string, CacheEntry<FacadeDescriptor | null>>();
const secretFingerprintCache = new Map<string, CacheEntry<string>>();
const hmacKeyCache = new Map<string, CacheEntry<CryptoKey>>();
const originProofCache = new Map<string, CacheEntry<string>>();

export function cacheGet<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  now: number
): { hit: true; value: T } | { hit: false } {
  const entry = cache.get(key);
  if (entry === undefined) return { hit: false };
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return { hit: false };
  }
  // Refresh insertion order so eviction removes the least recently used entry.
  cache.delete(key);
  cache.set(key, entry);
  return { hit: true, value: entry.value };
}

export function cacheSet<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  value: T,
  maxEntries: number,
  ttlMs: number,
  now: number
): void {
  for (const [existingKey, existing] of cache) {
    if (existing.expiresAt <= now) cache.delete(existingKey);
  }
  cache.delete(key);
  cache.set(key, { value, expiresAt: now + ttlMs });
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Drops all cached facade descriptors, secret fingerprints, HMAC keys, and origin proofs. */
export function clearRuntimeProxyOriginCaches(): void {
  facadeDescriptorCache.clear();
  secretFingerprintCache.clear();
  hmacKeyCache.clear();
  originProofCache.clear();
}

function facadeDescriptor(workerUrl: string): FacadeDescriptor | null {
  const now = Date.now();
  const cached = cacheGet(facadeDescriptorCache, workerUrl, now);
  if (cached.hit) return cached.value;
  const facade = runtimeCredentialProxyFacadeBaseUrl(workerUrl);
  let descriptor: FacadeDescriptor | null = null;
  if (facade !== null) {
    const base = new URL(facade);
    descriptor = {
      origin: base.origin,
      apiPathnamePrefix: `${base.pathname.replace(/\/+$/, '')}/api/`,
      isLocalHttp: base.protocol === 'http:' && isLocalFacadeUrl(base),
    };
  }
  cacheSet(
    facadeDescriptorCache,
    workerUrl,
    descriptor,
    FACADE_DESCRIPTOR_CACHE_MAX_ENTRIES,
    FACADE_DESCRIPTOR_CACHE_TTL_MS,
    now
  );
  return descriptor;
}

/** Whether the Worker facade is a local HTTP origin that container egress does not intercept. */
export function isLocalRuntimeProxyFacade(workerUrl: string | undefined): boolean {
  if (!workerUrl) return false;
  return facadeDescriptor(workerUrl)?.isLocalHttp ?? false;
}

async function secretFingerprint(secret: string): Promise<string> {
  const now = Date.now();
  const cached = cacheGet(secretFingerprintCache, secret, now);
  if (cached.hit) return cached.value;
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  const fingerprint = Buffer.from(digest).toString('hex');
  cacheSet(
    secretFingerprintCache,
    secret,
    fingerprint,
    SECRET_FINGERPRINT_CACHE_MAX_ENTRIES,
    SECRET_FINGERPRINT_CACHE_TTL_MS,
    now
  );
  return fingerprint;
}

async function hmacKeyForSecret(secret: string, fingerprint: string): Promise<CryptoKey> {
  const now = Date.now();
  const cached = cacheGet(hmacKeyCache, fingerprint, now);
  if (cached.hit) return cached.value;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  cacheSet(
    hmacKeyCache,
    fingerprint,
    key,
    ORIGIN_HMAC_KEY_CACHE_MAX_ENTRIES,
    ORIGIN_HMAC_KEY_CACHE_TTL_MS,
    now
  );
  return key;
}

/**
 * Reads a received proof. A value that is not exactly one well-formed proof,
 * such as a duplicated header joined as `a, b`, counts as absent.
 */
export function parseRuntimeProxyOriginProof(value: unknown): string | undefined {
  return typeof value === 'string' && PROOF_PATTERN.test(value) ? value : undefined;
}

type OriginEnv = CloudAgentNextSecretsEnv;

/**
 * The proof for one sandbox egress: a keyed MAC over its outbound id (the
 * Containers outbound container id). The
 * id alone is derivable from the sandbox id, so it is never the proof itself.
 */
export async function runtimeProxyOriginProof(
  env: OriginEnv,
  outboundId: string,
  ctx?: SecretsExecutionContext
): Promise<string | null> {
  const read = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).then(
    (value: string) => ({ available: true as const, value }),
    (error: unknown) => ({ available: false as const, error })
  );
  if (!read.available || read.value === '') {
    // Egress then sends no proof, and the origin gate denies its requests; make that visible.
    // The line names the classified read failure, so a pause of the bundle object (`unavailable`,
    // retryable) reads differently from a denied caller or a workload without the binding.
    const configured =
      secretsSource(env) === 'sts' ? env.STS !== undefined : env.NEXTAUTH_SECRET !== undefined;
    const failure = read.available ? undefined : secretReadFailure(read.error);
    let secretReason: string;
    if (failure !== undefined) secretReason = failure.reason;
    else if (!configured) secretReason = 'not_configured';
    else if (read.available) secretReason = 'empty';
    else secretReason = 'unclassified';
    logger
      .withFields({
        logTag: 'runtime_proxy_origin_proof_unavailable',
        secretReason,
        retryable: failure?.retryable ?? false,
      })
      .warn('Runtime proxy origin proof unavailable');
    return null;
  }
  const secret = read.value;
  const fingerprint = await secretFingerprint(secret);
  const proofKey = `${fingerprint}:${outboundId}`;
  const now = Date.now();
  const cachedProof = cacheGet(originProofCache, proofKey, now);
  if (cachedProof.hit) return cachedProof.value;
  const key = await hmacKeyForSecret(secret, fingerprint);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(PROOF_CONTEXT + outboundId));
  const proof = Buffer.from(mac).toString('base64url');
  cacheSet(
    originProofCache,
    proofKey,
    proof,
    ORIGIN_PROOF_CACHE_MAX_ENTRIES,
    ORIGIN_PROOF_CACHE_TTL_MS,
    now
  );
  return proof;
}

/** Facade routes are the `/api/` paths under the facade base; other Worker routes are not. */
function isFacadeRequest(url: URL, facade: FacadeDescriptor | null): boolean {
  if (facade === null) return false;
  return url.origin === facade.origin && url.pathname.startsWith(facade.apiPathnamePrefix);
}

/**
 * Replaces any sandbox-supplied origin header, and adds this sandbox's proof
 * only to runtime credential proxy facade and Session Sync requests.
 */
export async function withRuntimeProxyOrigin(
  request: Request,
  env: OriginEnv & { WORKER_URL?: string },
  outboundId: string,
  ctx?: SecretsExecutionContext
): Promise<Request> {
  const facade = env.WORKER_URL ? facadeDescriptor(env.WORKER_URL) : null;
  const url = new URL(request.url);
  const needsProof =
    isFacadeRequest(url, facade) ||
    (url.origin === CLOUD_AGENT_SESSION_SYNC_ORIGIN && url.pathname.startsWith('/v1/'));
  if (!needsProof && !request.headers.has(RUNTIME_PROXY_ORIGIN_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(RUNTIME_PROXY_ORIGIN_HEADER);
  const proof = needsProof ? await runtimeProxyOriginProof(env, outboundId, ctx) : null;
  if (proof !== null) headers.set(RUNTIME_PROXY_ORIGIN_HEADER, proof);
  return new Request(request, {
    headers,
    ...(proof !== null ? { redirect: 'manual' } : {}),
  });
}
