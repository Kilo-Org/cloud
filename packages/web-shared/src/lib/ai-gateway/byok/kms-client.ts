import { z } from 'zod';
import { waitUntil } from '@vercel/functions';
import { ServiceTokenError } from '@kilocode/service-token-client';
import { STS_BYOK_KMS_CREATE, STS_BYOK_KMS_DECRYPT } from '@kilocode/sts-contracts';
import type { BYOKApiKeyEnvelope } from '@kilocode/db/schema-types';
import {
  cacheByokDataKey,
  evictCachedByokDataKey,
  getCachedByokDataKey,
} from '@kilocode/web-shared/lib/ai-gateway/byok/data-key-cache';
import {
  byokDataKeyBinding,
  type ByokKmsContext,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-context';
import { decryptApiKey, encryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';

const KMS_REQUEST_TIMEOUT_MS = 5000;
/** One attempt plus two retries for a transient failure. */
export const KMS_MAX_ATTEMPTS = 3;
const KMS_RETRY_BASE_DELAY_MS = 100;
/** Time all attempts may take together, so an outage fails closed promptly instead of
 * stalling the gateway request for one full timeout per attempt. */
const KMS_TOTAL_BUDGET_MS = 8000;
/** A retry is worth issuing only with a slice of budget this large left: a shorter one can
 * only abort and would replace the specific error of the attempt before it with a timeout. */
const KMS_MIN_ATTEMPT_BUDGET_MS = 500;

type ByokKmsClientConfig = { url: string } & ({ auth: 'sts' } | { auth: 'legacy'; token: string });

const CreatedDataKeySchema = z.object({
  data_key: z.string().min(1),
  wrapped_dek: z.string().min(1),
  kms_key_id: z.string().min(1),
  kms_key_version: z.string().min(1),
});

const RetrievedDataKeySchema = z.object({ data_key: z.string().min(1) });

/**
 * `BYOK_KMS_SENDER_AUTH` selects the KMS credential: `sts` mints a short-lived STS BYOK KMS
 * token, `legacy` reads the shared `BYOK_KMS_SERVICE_TOKEN`. The confirmed Vercel production
 * deployment is pinned to `sts`, whatever the switch says, so a missing or stale value cannot
 * return it to the shared secret; staging, previews and local development read the switch.
 */
async function getByokKmsClientConfig(): Promise<ByokKmsClientConfig> {
  const url = getEnvVariable('BYOK_KMS_SERVICE_URL');
  if (!url) throw new Error('BYOK_KMS_SERVICE_URL is required');

  // Vercel sets both labels to `production` only on the production target's production
  // deployment; a staging, preview or local runtime never has both.
  const confirmedProduction =
    process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production';
  const auth = confirmedProduction ? 'sts' : getEnvVariable('BYOK_KMS_SENDER_AUTH');
  if (auth === 'sts') {
    if (process.env.VERCEL_ENV !== 'production' || process.env.VERCEL_TARGET_ENV !== 'production') {
      throw new Error('BYOK_KMS_SENDER_AUTH=sts requires Vercel production');
    }
    const target = URL.canParse(url) ? new URL(url) : null;
    if (
      target?.protocol !== 'https:' ||
      target.origin !== getEnvVariable('BYOK_KMS_EXPECTED_ORIGIN') ||
      target.username ||
      target.password ||
      target.search ||
      target.hash
    ) {
      throw new Error('BYOK KMS URL must match BYOK_KMS_EXPECTED_ORIGIN for STS auth');
    }
    return { url: `${target.origin}${target.pathname.replace(/\/+$/, '')}`, auth };
  }
  if (auth && auth !== 'legacy') throw new Error('BYOK_KMS_SENDER_AUTH must be legacy or sts');

  const token = await readServerSecret('BYOK_KMS_SERVICE_TOKEN').catch(() => '');
  if (!token)
    throw new Error('BYOK_KMS_SERVICE_TOKEN is required when BYOK_KMS_SERVICE_URL is set');

  return { url: url.replace(/\/+$/, ''), auth: 'legacy', token };
}

/** A timeout or a connection failure: the only transport failures a repeat can change. */
function isTransientKmsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  // fetch raises a TypeError for network-level failures such as a reset connection.
  if (error instanceof TypeError) return true;
  // AbortSignal.timeout rejects with a TimeoutError DOMException, which does not extend Error.
  const { name } = error as { name?: unknown };
  return name === 'TimeoutError' || name === 'AbortError';
}

type KmsAttempt =
  | { kind: 'response'; response: Response }
  | { kind: 'error'; error: unknown; retryable: boolean; retryAfterMs?: number };

/** The wait a `Retry-After` header asks for, in ms; a date is measured from `now`. */
function retryAfterMs(response: Response, now: number): number | null {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) return null;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

async function attemptKmsRequest(
  config: ByokKmsClientConfig,
  url: string,
  route: '/data-key' | '/decrypt',
  init: RequestInit,
  timeoutMs: number
): Promise<KmsAttempt> {
  const signal = AbortSignal.timeout(timeoutMs);
  let token: string;
  if (config.auth === 'legacy') {
    token = config.token;
  } else {
    const timeout = Promise.withResolvers<never>();
    const onAbort = () => timeout.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      token = await Promise.race([
        stsServiceToken(
          'production',
          route === '/data-key' ? STS_BYOK_KMS_CREATE : STS_BYOK_KMS_DECRYPT
        ),
        timeout.promise,
      ]);
    } catch (error) {
      const tokenError = error instanceof ServiceTokenError ? error : undefined;
      const retryAfterSeconds = tokenError?.retryAfterSeconds;
      return {
        kind: 'error',
        error: new Error('BYOK KMS STS credential unavailable'),
        retryable: tokenError ? tokenError.reason === 'unavailable' : isTransientKmsError(error),
        retryAfterMs: retryAfterSeconds === undefined ? undefined : retryAfterSeconds * 1000,
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  try {
    const response = await fetch(url, {
      ...init,
      cache: 'no-store',
      headers: { ...init.headers, authorization: `Bearer ${token}` },
      ...(config.auth === 'sts' ? { redirect: 'manual' } : {}),
      signal,
    });
    return { kind: 'response', response };
  } catch (error) {
    return { kind: 'error', error, retryable: isTransientKmsError(error) };
  }
}

async function sendToKms(
  config: ByokKmsClientConfig,
  route: '/data-key' | '/decrypt',
  init: RequestInit
): Promise<unknown> {
  const deadline = Date.now() + KMS_TOTAL_BUDGET_MS;
  const url = `${config.url}${route}`;
  let failure: unknown;
  for (let attempt = 1; ; attempt++) {
    const remainingMs = deadline - Date.now();
    if (attempt > 1 && remainingMs < KMS_MIN_ATTEMPT_BUDGET_MS) throw failure;
    const timeoutMs = Math.min(KMS_REQUEST_TIMEOUT_MS, remainingMs);
    const outcome = await attemptKmsRequest(config, url, route, init, timeoutMs);

    let error: unknown;
    let retryable: boolean;
    let retryAfter: number | null = null;
    if (outcome.kind === 'response') {
      if (outcome.response.ok) {
        const body: unknown = await outcome.response.json();
        return body;
      }
      const { status } = outcome.response;
      // Release the unused body so the retry reuses the connection.
      void outcome.response.body?.cancel().catch(() => {});
      error = new Error(`BYOK KMS ${new URL(url).pathname} failed with status ${status}`);
      // 408 and 429 are the 4xx answers a lagging or rate-limited KMS returns; every other 4xx
      // rejects the request itself, so a repeat would only add latency.
      retryable = status === 408 || status === 429 || status >= 500;
      if (retryable) retryAfter = retryAfterMs(outcome.response, Date.now());
    } else {
      ({ error, retryable } = outcome);
      retryAfter = outcome.retryAfterMs ?? null;
    }

    if (!retryable || attempt >= KMS_MAX_ATTEMPTS) throw error;

    // A rate-limited service can ask for a specific wait; sleeping shorter gains nothing, and a
    // hint that leaves too little budget for another attempt fails the call now.
    const delayMs = Math.max(
      KMS_RETRY_BASE_DELAY_MS * attempt + Math.random() * KMS_RETRY_BASE_DELAY_MS,
      retryAfter ?? 0
    );
    if (deadline - Date.now() - delayMs < KMS_MIN_ATTEMPT_BUDGET_MS) throw error;
    failure = error;
    const { promise: slept, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, delayMs);
    await slept;
  }
}

export type ByokDataKey = z.infer<typeof CreatedDataKeySchema>;

/**
 * Requests a data key bound to `context`. The request carries identifiers only, never
 * the plaintext, so callers can issue it before the secret is available (for example
 * ahead of a database transaction) and encrypt later with `encryptByokWithDataKey`.
 */
export async function createByokDataKey({
  context,
  actorUserId,
}: {
  context: ByokKmsContext;
  actorUserId: string;
}): Promise<ByokDataKey> {
  const config = await getByokKmsClientConfig();

  return CreatedDataKeySchema.parse(
    await sendToKms(config, '/data-key', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...context, actor_user_id: actorUserId }),
    })
  );
}

export function encryptByokWithDataKey(apiKey: string, dataKey: ByokDataKey): BYOKApiKeyEnvelope {
  return {
    encrypted_data: encryptApiKey(apiKey, dataKey.data_key),
    wrapped_dek: dataKey.wrapped_dek,
    kms_key_id: dataKey.kms_key_id,
    kms_key_version: dataKey.kms_key_version,
    algorithm: 'aes-256-gcm',
    envelope_version: 1,
  };
}

export async function encryptByokForStorage({
  apiKey,
  context,
  actorUserId,
}: {
  apiKey: string;
  context: ByokKmsContext;
  actorUserId: string;
}): Promise<BYOKApiKeyEnvelope> {
  const dataKey = await createByokDataKey({ context, actorUserId });
  return encryptByokWithDataKey(apiKey, dataKey);
}

export async function decryptByokEnvelope(
  envelope: BYOKApiKeyEnvelope,
  context: ByokKmsContext
): Promise<string> {
  const config = await getByokKmsClientConfig();

  // The KMS request is always sent, in parallel with the cache read, so every decrypt reaches the
  // service. A cache hit does not wait for it and ignores its result; a miss uses it.
  const kmsRequest = sendToKms(config, '/decrypt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(byokDataKeyBinding(envelope, context)),
  }).then(response => RetrievedDataKeySchema.parse(response));
  // Handle rejection while the cache read is pending; a miss still awaits the original below.
  const audit = kmsRequest.catch(() => undefined);

  const cachedDataKey = await getCachedByokDataKey(envelope, context);
  if (cachedDataKey) {
    let apiKey: string | undefined;
    try {
      apiKey = decryptApiKey(envelope.encrypted_data, cachedDataKey);
    } catch {
      // An entry that no longer opens the ciphertext is damaged; the KMS response decides.
      void evictCachedByokDataKey(envelope, context);
    }
    if (apiKey !== undefined) {
      waitUntil(audit);
      return apiKey;
    }
  }

  const { data_key } = await kmsRequest;
  const apiKey = decryptApiKey(envelope.encrypted_data, data_key);
  // Cached only once it has opened the ciphertext. Not awaited, so a slow Redis never delays
  // the request that already has its key.
  void cacheByokDataKey(envelope, context, data_key);
  return apiKey;
}
