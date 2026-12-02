import { z } from 'zod';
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
import {
  decryptApiKey,
  encryptApiKey,
  type EncryptedData,
} from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type {
  ByokKmsFailure,
  ByokKmsResult,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-failure';

export {
  byokKmsFailureName,
  type ByokKmsFailure,
  type ByokKmsResult,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-failure';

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

type ByokKmsClientConfig = {
  url: string;
  token: string;
};

function kmsFailure(error: unknown, retryable = false): { ok: false; failure: ByokKmsFailure } {
  return { ok: false, failure: { error, retryable } };
}

/** Unwraps a result for the callers that still handle a KMS failure as a thrown error. */
function valueOrThrow<T>(result: ByokKmsResult<T>): T {
  if (!result.ok) throw result.failure.error;
  return result.value;
}

const CreatedDataKeySchema = z.object({
  data_key: z.string().min(1),
  wrapped_dek: z.string().min(1),
  kms_key_id: z.string().min(1),
  kms_key_version: z.string().min(1),
});

const RetrievedDataKeySchema = z.object({ data_key: z.string().min(1) });

async function getByokKmsClientConfig(): Promise<ByokKmsResult<ByokKmsClientConfig>> {
  const url = getEnvVariable('BYOK_KMS_SERVICE_URL');
  if (!url) return kmsFailure(new Error('BYOK_KMS_SERVICE_URL is required'));

  let token: string;
  try {
    token = await readServerSecret('BYOK_KMS_SERVICE_TOKEN');
  } catch (error) {
    // The reader's own error can carry details, so only its retryability is kept: a secret store
    // that is briefly unavailable can answer on retry, a missing or denied secret cannot.
    if (isRetryableSecretFailure(error)) {
      return kmsFailure(new Error('BYOK_KMS_SERVICE_TOKEN is temporarily unavailable'), true);
    }
    token = '';
  }
  if (!token) {
    return kmsFailure(
      new Error('BYOK_KMS_SERVICE_TOKEN is required when BYOK_KMS_SERVICE_URL is set')
    );
  }

  return { ok: true, value: { url: url.replace(/\/+$/, ''), token } };
}

/** A `SecretUnavailableError` the secret store marks retryable, matched by shape. */
function isRetryableSecretFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'retryable' in error &&
    error.retryable === true
  );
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
  | { kind: 'error'; error: unknown; retryable: boolean };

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
  init: RequestInit,
  timeoutMs: number
): Promise<KmsAttempt> {
  try {
    const response = await fetch(url, {
      ...init,
      cache: 'no-store',
      headers: { ...init.headers, authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { kind: 'response', response };
  } catch (error) {
    return { kind: 'error', error, retryable: isTransientKmsError(error) };
  }
}

async function readJsonBody(response: Response): Promise<ByokKmsResult<unknown>> {
  try {
    return { ok: true, value: await response.json() };
  } catch (error) {
    // The request timeout also bounds the body, so a stalled or dropped body is an outage; a
    // body that does not parse is not.
    return kmsFailure(error, isTransientKmsError(error));
  }
}

async function sendToKms(
  config: ByokKmsClientConfig,
  url: string,
  init: RequestInit
): Promise<ByokKmsResult<unknown>> {
  const deadline = Date.now() + KMS_TOTAL_BUDGET_MS;
  let failure: unknown;
  for (let attempt = 1; ; attempt++) {
    const remainingMs = deadline - Date.now();
    // Only a retryable failure reaches another attempt, so running out of budget leaves one.
    if (attempt > 1 && remainingMs < KMS_MIN_ATTEMPT_BUDGET_MS) return kmsFailure(failure, true);
    const timeoutMs = Math.min(KMS_REQUEST_TIMEOUT_MS, remainingMs);
    const outcome = await attemptKmsRequest(config, url, init, timeoutMs);

    let error: unknown;
    let retryable: boolean;
    let retryAfter: number | null = null;
    if (outcome.kind === 'response') {
      if (outcome.response.ok) return await readJsonBody(outcome.response);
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
    }

    // A rate-limited service can ask for a specific wait; sleeping shorter gains nothing, and a
    // hint that reaches past the budget fails the call now instead of after another attempt.
    const delayMs = Math.max(
      KMS_RETRY_BASE_DELAY_MS * attempt + Math.random() * KMS_RETRY_BASE_DELAY_MS,
      retryAfter ?? 0
    );
    if (!retryable || attempt >= KMS_MAX_ATTEMPTS || Date.now() + delayMs >= deadline) {
      return kmsFailure(error, retryable);
    }
    failure = error;
    const { promise: slept, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, delayMs);
    await slept;
  }
}

export type ByokDataKey = z.infer<typeof CreatedDataKeySchema>;

function parseKmsResponse<T>(
  schema: z.ZodType<T>,
  response: ByokKmsResult<unknown>
): ByokKmsResult<T> {
  if (!response.ok) return response;
  const parsed = schema.safeParse(response.value);
  return parsed.success ? { ok: true, value: parsed.data } : kmsFailure(parsed.error);
}

/**
 * Requests a data key bound to `context`. The request carries identifiers only, never
 * the plaintext, so callers can issue it before the secret is available (for example
 * ahead of a database transaction) and encrypt later with `encryptByokWithDataKey`.
 */
export async function requestByokDataKey({
  context,
  actorUserId,
}: {
  context: ByokKmsContext;
  actorUserId: string;
}): Promise<ByokKmsResult<ByokDataKey>> {
  const config = await getByokKmsClientConfig();
  if (!config.ok) return config;
  const { url, token } = config.value;

  return parseKmsResponse(
    CreatedDataKeySchema,
    await sendToKms({ url, token }, `${url}/data-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...context, actor_user_id: actorUserId }),
    })
  );
}

/** `requestByokDataKey`, throwing the failure. */
export async function createByokDataKey(params: {
  context: ByokKmsContext;
  actorUserId: string;
}): Promise<ByokDataKey> {
  return valueOrThrow(await requestByokDataKey(params));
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

/** The plaintext `dataKey` opens, or a non-retryable failure when it does not open it. */
function openWithDataKey(encryptedData: EncryptedData, dataKey: string): ByokKmsResult<string> {
  try {
    return { ok: true, value: decryptApiKey(encryptedData, dataKey) };
  } catch (error) {
    return kmsFailure(error);
  }
}

/**
 * Opens a credential envelope. A KMS failure, or a data key that does not open the ciphertext,
 * is returned as a failure rather than thrown.
 */
export async function openByokEnvelope(
  envelope: BYOKApiKeyEnvelope,
  context: ByokKmsContext
): Promise<ByokKmsResult<string>> {
  const config = await getByokKmsClientConfig();
  if (!config.ok) return config;
  const { url, token } = config.value;

  // The KMS request is always sent, in parallel with the cache read, so every decrypt reaches the
  // service. A cache hit does not wait for it and ignores its result; a miss uses it.
  const kmsRequest = sendToKms({ url, token }, `${url}/decrypt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(byokDataKeyBinding(envelope, context)),
  }).then(response => parseKmsResponse(RetrievedDataKeySchema, response));
  // Failures resolve as results; this only marks an unexpected rejection as handled while the
  // cache read is pending. A miss still awaits the request below.
  kmsRequest.catch(() => {});

  const cachedDataKey = await getCachedByokDataKey(envelope, context);
  if (cachedDataKey) {
    const cached = openWithDataKey(envelope.encrypted_data, cachedDataKey);
    if (cached.ok) return cached;
    // An entry that no longer opens the ciphertext is damaged; the KMS response decides.
    void evictCachedByokDataKey(envelope, context);
  }

  const retrieved = await kmsRequest;
  if (!retrieved.ok) return retrieved;
  const { data_key } = retrieved.value;
  const opened = openWithDataKey(envelope.encrypted_data, data_key);
  // Cached only once it has opened the ciphertext. Not awaited, so a slow Redis never delays
  // the request that already has its key.
  if (opened.ok) void cacheByokDataKey(envelope, context, data_key);
  return opened;
}

/** `openByokEnvelope`, throwing the failure. */
export async function decryptByokEnvelope(
  envelope: BYOKApiKeyEnvelope,
  context: ByokKmsContext
): Promise<string> {
  return valueOrThrow(await openByokEnvelope(envelope, context));
}
