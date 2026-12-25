import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { SELECTED_MODEL_UNAVAILABLE_MESSAGE } from '@kilocode/app-shared/code-review';
import {
  FEATURE_HEADER,
  KNOWN_PLATFORMS,
  validateFeatureHeader,
  type FeatureValue,
} from '@kilocode/app-shared/platforms';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { readCloudAgentNextSecret } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { DEFAULT_BACKEND_URL } from './constants.js';
import { logger } from './logger.js';
import { modelValidationAudience } from './model-validation-audience.js';
import { dispatchedKilocodeModelId } from './persistence/model-utils.js';
import type { PersistenceEnv } from './persistence/types.js';

const MODEL_VALIDATION_TIMEOUT_MS = 5_000;
const MODEL_VALIDATION_MAX_ATTEMPTS = 3;
const MODEL_VALIDATION_RETRY_BASE_DELAY_MS = 100;
const MODEL_VALIDATION_RETRY_WAIT_BUDGET_MS = 2_000;
const MODEL_VALIDATION_RETRY_AFTER_MAX_MS = 30_000;
const MODEL_VALIDATION_CACHE_TTL_MS = 60_000;
const MODEL_VALIDATION_CACHE_MAX_ENTRIES = 500;
const MODEL_VALIDATION_COOLDOWN_MAX_ENTRIES = 500;
const MODEL_VALIDATION_UNAVAILABLE_MESSAGE = 'Model availability could not be verified';
const KNOWN_PLATFORM_LABELS: ReadonlySet<string> = new Set(KNOWN_PLATFORMS);
const RETRY_AFTER_DELTA_SECONDS_RE = /^\d+$/;
const RETRY_AFTER_HTTP_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RETRY_AFTER_MONTH_INDEX: Readonly<Record<string, number | undefined>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

type ModelValidationEnv = Pick<
  PersistenceEnv,
  'KILOCODE_BACKEND_BASE_URL' | 'KILO_OPENROUTER_BASE' | 'KILOCODE_ORG_ID_OVERRIDE'
> &
  Partial<Pick<PersistenceEnv, 'NEXTAUTH_SECRET'>> & {
    /**
     * E2E only: the fake Worker serves the catalogue that stands in for the
     * official backend. Absent in production; rendered into the e2e Worker.
     */
    E2E_MODEL_VALIDATION_BASE_URL?: string;
  };

type EffectiveCatalogContext = {
  token?: string;
  organizationId?: string;
  feature: FeatureValue;
  runtimeCredential?: boolean;
  proof?: string;
};

type ValidationFailureKind =
  | 'fetch-timeout'
  | 'fetch-error'
  | 'http-error'
  | 'invalid-json'
  | 'invalid-response'
  | 'cooldown';

type ValidationFailure = {
  kind: ValidationFailureKind;
  attempt: number;
  httpStatus?: number;
};

type ValidationLogContext = {
  procedure: string;
  model: string;
  source: 'official' | 'override';
  organizationPresent: boolean;
};

type ModelValidationResult =
  | { type: 'valid'; source: 'official' | 'override'; organizationPresent: boolean }
  | {
      type: 'skipped';
      source: 'official';
      organizationPresent: boolean;
      failure: ValidationFailure;
    }
  | { type: 'unavailable-model'; source: 'official' | 'override'; organizationPresent: boolean }
  | {
      type: 'access-denied';
      source: 'official' | 'override';
      organizationPresent: boolean;
      failure: ValidationFailure;
    }
  | {
      type: 'validation-unavailable';
      source: 'official' | 'override';
      organizationPresent: boolean;
      failure: ValidationFailure;
    };

export type AssertKiloModelAvailableInput = {
  env: ModelValidationEnv;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  submittedModel: string | undefined | null;
  originalToken?: string;
  originalOrganizationId?: string;
  createdOnPlatform?: string;
  procedure: string;
};

const officialValidationResponseSchema = z.union([
  z.object({ valid: z.literal(true) }),
  z.object({ valid: z.literal(false), reason: z.literal('unavailable') }),
]);

type FetchValidationResult =
  | { type: 'response'; response: Response }
  | { type: 'failure'; kind: 'fetch-timeout' | 'fetch-error' };

type EndpointValidationResult =
  | { type: 'validated'; valid: boolean }
  | { type: 'http-error'; status: number; failure: ValidationFailure }
  | { type: 'unavailable'; failure: ValidationFailure };

type CachedModelValidationResult = {
  result: Extract<ModelValidationResult, { type: 'valid' }>;
  expiresAt: number;
};

const modelValidationCache = new Map<string, CachedModelValidationResult>();
const modelValidationRateLimitCooldowns = new Map<string, number>();

export function clearModelValidationCache(): void {
  modelValidationCache.clear();
  modelValidationRateLimitCooldowns.clear();
}

function pruneExpiredRateLimitCooldowns(now: number): void {
  for (const [url, cooldownUntil] of modelValidationRateLimitCooldowns) {
    if (cooldownUntil <= now) {
      modelValidationRateLimitCooldowns.delete(url);
    }
  }
}

function activeRateLimitCooldownUntil(url: string, now: number): number {
  const cooldownUntil = modelValidationRateLimitCooldowns.get(url);
  if (cooldownUntil === undefined) return 0;
  if (cooldownUntil <= now) {
    modelValidationRateLimitCooldowns.delete(url);
    return 0;
  }
  return cooldownUntil;
}

function recordRateLimitCooldown(url: string, cooldownMs: number, now: number): void {
  pruneExpiredRateLimitCooldowns(now);
  const existingCooldownUntil = modelValidationRateLimitCooldowns.get(url);
  const proposedCooldownUntil = now + cooldownMs;
  const cooldownUntil =
    existingCooldownUntil !== undefined && existingCooldownUntil > proposedCooldownUntil
      ? existingCooldownUntil
      : proposedCooldownUntil;
  modelValidationRateLimitCooldowns.delete(url);
  while (modelValidationRateLimitCooldowns.size >= MODEL_VALIDATION_COOLDOWN_MAX_ENTRIES) {
    const oldestKey = modelValidationRateLimitCooldowns.keys().next().value;
    if (oldestKey === undefined) break;
    modelValidationRateLimitCooldowns.delete(oldestKey);
  }
  modelValidationRateLimitCooldowns.set(url, cooldownUntil);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function modelValidationCacheKey(
  selectedUrl: string,
  officialUrl: string,
  modelId: string,
  context: EffectiveCatalogContext
): string {
  const tokenDigest = sha256Hex(context.token ?? '');
  return JSON.stringify([
    selectedUrl,
    officialUrl,
    modelId,
    context.organizationId ?? null,
    context.feature,
    Boolean(context.runtimeCredential),
    tokenDigest,
  ]);
}

function readModelValidationCache(key: string): CachedModelValidationResult['result'] | undefined {
  const entry = modelValidationCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    modelValidationCache.delete(key);
    return undefined;
  }
  // Refresh insertion order so the most recently used entry is evicted last.
  modelValidationCache.delete(key);
  modelValidationCache.set(key, entry);
  return entry.result;
}

function writeModelValidationCache(
  key: string,
  result: CachedModelValidationResult['result']
): void {
  modelValidationCache.delete(key);
  while (modelValidationCache.size >= MODEL_VALIDATION_CACHE_MAX_ENTRIES) {
    const oldestKey = modelValidationCache.keys().next().value;
    if (oldestKey === undefined) break;
    modelValidationCache.delete(oldestKey);
  }
  modelValidationCache.set(key, {
    result,
    expiresAt: Date.now() + MODEL_VALIDATION_CACHE_TTL_MS,
  });
}

function effectiveCatalogContext(input: AssertKiloModelAvailableInput): EffectiveCatalogContext {
  return {
    token: input.originalToken,
    organizationId: input.env.KILOCODE_ORG_ID_OVERRIDE ?? input.originalOrganizationId,
    feature: validateFeatureHeader(input.createdOnPlatform ?? null) ?? 'cloud-agent',
  };
}

/**
 * The caller platform for a log line. A known label passes through; absent and
 * unrecognized input gets a fixed value, so request text never enters telemetry.
 */
function loggedCreatedOnPlatform(createdOnPlatform: string | undefined): string {
  if (!createdOnPlatform) return 'missing';
  return KNOWN_PLATFORM_LABELS.has(createdOnPlatform) ? createdOnPlatform : 'unrecognized';
}

function requestHeaders(context: EffectiveCatalogContext): Headers {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  headers.set(FEATURE_HEADER, context.feature);
  if (context.proof) headers.set(RUNTIME_PROXY_ATTESTATION_HEADER, context.proof);
  if (context.token) headers.set('Authorization', `Bearer ${context.token}`);
  if (context.organizationId) {
    headers.set('X-KiloCode-OrganizationId', context.organizationId);
  }
  return headers;
}

function validationFailureLogFields(failure: ValidationFailure): Record<string, unknown> {
  return {
    failureKind: failure.kind,
    attempt: failure.attempt,
    ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
  };
}

function logValidationFailure(context: ValidationLogContext, failure: ValidationFailure): void {
  logger
    .withFields({
      procedure: context.procedure,
      catalogSource: context.source,
      organizationPresent: context.organizationPresent,
      model: context.model,
      ...validationFailureLogFields(failure),
    })
    .warn('Model validation attempt failed');
}

function isFetchTimeoutError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<FetchValidationResult> {
  try {
    return {
      type: 'response',
      response: await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(MODEL_VALIDATION_TIMEOUT_MS),
      }),
    };
  } catch (error) {
    return {
      type: 'failure',
      kind: isFetchTimeoutError(error) ? 'fetch-timeout' : 'fetch-error',
    };
  }
}

function isTransientValidationStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterHttpDateMs(value: string): number | undefined {
  const match = RETRY_AFTER_HTTP_DATE_RE.exec(value);
  if (!match) return undefined;
  const [, dayText, monthText, yearText, hourText, minuteText, secondText] = match;
  if (
    dayText === undefined ||
    monthText === undefined ||
    yearText === undefined ||
    hourText === undefined ||
    minuteText === undefined ||
    secondText === undefined
  ) {
    return undefined;
  }
  const month = RETRY_AFTER_MONTH_INDEX[monthText];
  if (month === undefined) return undefined;
  const year = Number(yearText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  const retryAt = Date.UTC(year, month, day, hour, minute, second);
  const parsed = new Date(retryAt);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return retryAt;
}

function parseRetryAfterMs(value: string | null, now: number): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (RETRY_AFTER_DELTA_SECONDS_RE.test(trimmed)) {
    return Math.min(Number(trimmed) * 1_000, MODEL_VALIDATION_RETRY_AFTER_MAX_MS);
  }
  const retryAt = parseRetryAfterHttpDateMs(trimmed);
  if (retryAt === undefined) return undefined;
  return Math.min(Math.max(0, retryAt - now), MODEL_VALIDATION_RETRY_AFTER_MAX_MS);
}

function boundedJitteredBackoffMs(attempt: number): number {
  const ceilingMs = MODEL_VALIDATION_RETRY_BASE_DELAY_MS * 2 ** attempt;
  const floorMs = ceilingMs / 2;
  return Math.round(floorMs + Math.random() * (ceilingMs - floorMs));
}

function boundedPositiveJitterMs(): number {
  return 1 + Math.floor(Math.random() * MODEL_VALIDATION_RETRY_BASE_DELAY_MS);
}

async function waitBeforeValidationRetry(delayMs: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, delayMs));
}

async function validateEndpoint(
  url: string,
  init: RequestInit,
  logContext: ValidationLogContext
): Promise<EndpointValidationResult> {
  let ownCooldownUntil = 0;
  let remainingWaitBudgetMs = MODEL_VALIDATION_RETRY_WAIT_BUDGET_MS;

  const recordCooldown = (cooldownMs: number, now: number): void => {
    recordRateLimitCooldown(url, cooldownMs, now);
    ownCooldownUntil = Math.max(ownCooldownUntil, now + cooldownMs);
  };

  const waitForRetry = async (delayMs: number): Promise<void> => {
    remainingWaitBudgetMs = Math.max(0, remainingWaitBudgetMs - delayMs);
    await waitBeforeValidationRetry(delayMs);
  };

  const recordFailure = (
    kind: ValidationFailureKind,
    attemptIndex: number,
    httpStatus?: number
  ): ValidationFailure => {
    const failure: ValidationFailure = {
      kind,
      attempt: attemptIndex + 1,
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
    logValidationFailure(logContext, failure);
    return failure;
  };

  const isLastAttempt = (attemptIndex: number): boolean =>
    attemptIndex >= MODEL_VALIDATION_MAX_ATTEMPTS - 1;

  for (let attempt = 0; ; attempt += 1) {
    const now = Date.now();
    const cooldownUntil = activeRateLimitCooldownUntil(url, now);
    if (cooldownUntil > ownCooldownUntil) {
      return { type: 'unavailable', failure: recordFailure('cooldown', attempt) };
    }

    const fetched = await fetchWithTimeout(url, init);
    if (fetched.type === 'failure') {
      const failure = recordFailure(fetched.kind, attempt);
      if (isLastAttempt(attempt)) return { type: 'unavailable', failure };
      await waitForRetry(boundedJitteredBackoffMs(attempt));
      continue;
    }
    const response = fetched.response;

    const responseNow = Date.now();
    const retryAfterHeader =
      response.status === 429 || response.status === 503
        ? response.headers.get('retry-after')
        : null;

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // The body may be null or already closed.
      }
      const failure = recordFailure('http-error', attempt, response.status);
      if (!isTransientValidationStatus(response.status)) {
        return { type: 'http-error', status: response.status, failure };
      }

      const retryAfterMs =
        response.status === 429 || response.status === 503
          ? parseRetryAfterMs(retryAfterHeader, responseNow)
          : undefined;
      let cooldownMs: number | undefined;
      let delayMs: number | undefined;

      if (response.status === 429) {
        if (retryAfterMs !== undefined) {
          cooldownMs = retryAfterMs;
          if (!isLastAttempt(attempt)) {
            if (retryAfterMs > remainingWaitBudgetMs) {
              recordCooldown(cooldownMs, responseNow);
              return { type: 'unavailable', failure };
            }
            delayMs = retryAfterMs + boundedPositiveJitterMs();
          }
        } else {
          delayMs = boundedJitteredBackoffMs(attempt);
          cooldownMs = delayMs;
        }
      } else if (response.status === 503 && retryAfterMs !== undefined) {
        cooldownMs = retryAfterMs;
        if (!isLastAttempt(attempt)) {
          if (retryAfterMs > remainingWaitBudgetMs) {
            recordCooldown(cooldownMs, responseNow);
            return { type: 'unavailable', failure };
          }
          delayMs = retryAfterMs + boundedPositiveJitterMs();
        }
      } else if (!isLastAttempt(attempt)) {
        delayMs = boundedJitteredBackoffMs(attempt);
      }

      if (cooldownMs !== undefined) {
        recordCooldown(cooldownMs, responseNow);
      }
      if (isLastAttempt(attempt) || delayMs === undefined) {
        return { type: 'unavailable', failure };
      }
      await waitForRetry(delayMs);
      continue;
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const kind: ValidationFailureKind = isFetchTimeoutError(error)
        ? 'fetch-timeout'
        : error instanceof SyntaxError
          ? 'invalid-json'
          : 'fetch-error';
      const failure = recordFailure(kind, attempt);
      if (isLastAttempt(attempt)) return { type: 'unavailable', failure };
      await waitForRetry(boundedJitteredBackoffMs(attempt));
      continue;
    }

    const parsed = officialValidationResponseSchema.safeParse(body);
    if (parsed.success) {
      return { type: 'validated', valid: parsed.data.valid };
    }
    const failure = recordFailure('invalid-response', attempt);
    if (isLastAttempt(attempt)) return { type: 'unavailable', failure };
    await waitForRetry(boundedJitteredBackoffMs(attempt));
  }
}

function anonymousCatalogContext(feature: FeatureValue): EffectiveCatalogContext {
  return { feature };
}

/**
 * The e2e catalogue base, honoured only when it has the same origin as
 * `KILO_OPENROUTER_BASE`. This keeps a session bearer and an attestation proof
 * on the origin that already receives the model traffic.
 */
function e2eValidationBaseUrl(env: ModelValidationEnv): string | undefined {
  const value = env.E2E_MODEL_VALIDATION_BASE_URL;
  if (!value || !env.KILO_OPENROUTER_BASE) return undefined;
  try {
    return new URL(value).origin === new URL(env.KILO_OPENROUTER_BASE).origin ? value : undefined;
  } catch {
    return undefined;
  }
}

function officialValidationUrl(
  env: ModelValidationEnv,
  organizationId: string | undefined
): string {
  const configured = e2eValidationBaseUrl(env) ?? env.KILOCODE_BACKEND_BASE_URL;
  const backendUrl = (configured ?? DEFAULT_BACKEND_URL).replace(/\/+$/, '');
  return organizationId
    ? `${backendUrl}/api/organizations/${encodeURIComponent(organizationId)}/models/validate`
    : `${backendUrl}/api/openrouter/models/validate`;
}

async function validateFromSource(
  validationUrl: string,
  publicOfficialUrl: string,
  source: 'official' | 'override',
  modelId: string,
  context: EffectiveCatalogContext,
  procedure: string
): Promise<ModelValidationResult> {
  const organizationPresent = Boolean(context.organizationId);
  const result = await validateEndpoint(
    validationUrl,
    {
      method: 'POST',
      headers: requestHeaders(context),
      ...(context.runtimeCredential ? { redirect: 'manual' as const } : {}),
      body: JSON.stringify({ modelId }),
    },
    {
      procedure,
      model: modelId,
      source,
      organizationPresent,
    }
  );
  if (result.type === 'unavailable') {
    return { type: 'validation-unavailable', source, organizationPresent, failure: result.failure };
  }
  if (result.type === 'http-error') {
    if (source === 'official' && result.status === 404 && !context.runtimeCredential)
      return { type: 'skipped', source: 'official', organizationPresent, failure: result.failure };
    if (result.status === 401 && context.runtimeCredential) {
      return { type: 'access-denied', source, organizationPresent, failure: result.failure };
    }
    if (result.status === 401 && (context.token || context.organizationId)) {
      return validateFromSource(
        publicOfficialUrl,
        publicOfficialUrl,
        'official',
        modelId,
        anonymousCatalogContext(context.feature),
        procedure
      );
    }
    if (result.status === 403) {
      return { type: 'access-denied', source, organizationPresent, failure: result.failure };
    }
    return { type: 'validation-unavailable', source, organizationPresent, failure: result.failure };
  }
  return result.valid
    ? { type: 'valid', source, organizationPresent }
    : { type: 'unavailable-model', source, organizationPresent };
}

export function buildKiloOverrideValidationUrl(
  baseURL: string,
  organizationId: string | undefined
): string {
  const trimmed = baseURL.replace(/\/+$/, '');
  let modelsBaseUrl: string;
  if (organizationId) {
    const encodedOrganizationId = encodeURIComponent(organizationId);
    const apiBase = trimmed.replace(/\/api\/openrouter$/, '/api');
    modelsBaseUrl = apiBase.includes('/api/organizations/')
      ? apiBase
      : apiBase.endsWith('/api')
        ? `${apiBase}/organizations/${encodedOrganizationId}`
        : `${apiBase}/api/organizations/${encodedOrganizationId}`;
  } else {
    modelsBaseUrl = trimmed.includes('/openrouter')
      ? trimmed
      : trimmed.endsWith('/api')
        ? `${trimmed}/openrouter`
        : `${trimmed}/api/openrouter`;
  }
  return `${modelsBaseUrl}/models/validate`;
}

function catalogBaseUrlEncodedInToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const match = token.match(/^(https?:\/\/[^:]+(?::\d+)?(?:\/[^:]*)?):/);
  if (!match) return undefined;
  try {
    return new URL(match[1]).toString().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

// Decoding only selects the stricter path; every claim used to issue proof is verified below.
async function attestCatalogContext(
  env: ModelValidationEnv,
  context: EffectiveCatalogContext,
  selectedUrl: string,
  officialUrl: string,
  ctx?: SecretsExecutionContext
): Promise<void> {
  if (!context.token) return;
  const encodedBase = catalogBaseUrlEncodedInToken(context.token);
  const token = encodedBase
    ? context.token.slice(context.token.lastIndexOf(':') + 1)
    : context.token;
  const decoded = jwt.decode(token);
  if (!decoded || typeof decoded === 'string' || !('runtimeAuthorization' in decoded)) return;
  context.runtimeCredential = true;
  const deny = () =>
    new TRPCError({ code: 'FORBIDDEN', message: 'Model catalog authentication unavailable' });
  // Only the exact configured backend route may receive a runtime proof or bearer.
  if (encodedBase || selectedUrl !== officialUrl) throw deny();
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret) throw deny();
  try {
    const audience = modelValidationAudience(env, context.organizationId);
    const verified = await verifyKiloTokenForPolicy(token, secret, { audience, mode: 'required' });
    if (verified.claims.organizationId !== context.organizationId) throw deny();
    const authorization = verified.claims.runtimeAuthorization;
    if (!authorization || authorization.resourceKind !== 'cloud-agent-next') throw deny();
    context.proof = await issueRuntimeProxyAttestation({
      secret,
      audience,
      userId: verified.userId,
      authorizationId: authorization.id,
      resourceId: authorization.resourceId,
      bearer: token,
    });
  } catch {
    throw deny();
  }
}

export async function assertKiloModelAvailable(
  input: AssertKiloModelAvailableInput
): Promise<void> {
  const modelId = dispatchedKilocodeModelId(input.submittedModel);
  if (!modelId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'No model specified and session has no default model',
    });
  }

  const context = effectiveCatalogContext(input);
  const startTime = Date.now();
  const officialUrl = officialValidationUrl(input.env, context.organizationId);
  const publicOfficialUrl = context.organizationId
    ? officialValidationUrl(input.env, undefined)
    : officialUrl;
  const tokenSelectedBaseUrl = catalogBaseUrlEncodedInToken(context.token);
  let source: 'official' | 'override' = 'official';
  let selectedUrl = officialUrl;
  if (tokenSelectedBaseUrl) {
    source = 'override';
    selectedUrl = `${tokenSelectedBaseUrl}/models/validate`;
  } else if (input.env.KILO_OPENROUTER_BASE) {
    source = 'override';
    selectedUrl = buildKiloOverrideValidationUrl(
      input.env.KILO_OPENROUTER_BASE,
      context.organizationId
    );
  }
  await attestCatalogContext(input.env, context, selectedUrl, officialUrl, input.ctx);
  const cacheKey = modelValidationCacheKey(selectedUrl, officialUrl, modelId, context);
  let result: ModelValidationResult | undefined = readModelValidationCache(cacheKey);
  if (!result) {
    result = await validateFromSource(
      selectedUrl,
      publicOfficialUrl,
      source,
      modelId,
      context,
      input.procedure
    );
    if (result.type === 'valid') {
      writeModelValidationCache(cacheKey, result);
    }
  }
  const failure =
    result.type === 'skipped' ||
    result.type === 'access-denied' ||
    result.type === 'validation-unavailable'
      ? result.failure
      : undefined;
  const fields = {
    procedure: input.procedure,
    catalogSource: result.source,
    organizationPresent: result.organizationPresent,
    model: modelId,
    responseClass: result.type,
    ...(failure ? validationFailureLogFields(failure) : {}),
    elapsedMs: Date.now() - startTime,
  };

  if (result.type === 'valid') {
    logger.withFields(fields).info('Model availability validated');
    return;
  }
  if (result.type === 'skipped') {
    logger
      .withFields(fields)
      .warn('Model availability validation skipped after official 404 response');
    return;
  }
  if (result.type === 'unavailable-model') {
    logger
      .withFields({
        ...fields,
        createdOnPlatform: loggedCreatedOnPlatform(input.createdOnPlatform),
      })
      .warn('Selected model is unavailable');
    throw new TRPCError({ code: 'BAD_REQUEST', message: SELECTED_MODEL_UNAVAILABLE_MESSAGE });
  }
  if (result.type === 'access-denied') {
    logger.withFields(fields).warn('Model catalog access denied');
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Model catalog access denied for this cloud agent session',
    });
  }

  logger.withFields(fields).error('Model validation unavailable');
  throw new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: MODEL_VALIDATION_UNAVAILABLE_MESSAGE,
    cause: {
      error: 'MODEL_VALIDATION_UNAVAILABLE',
      message: MODEL_VALIDATION_UNAVAILABLE_MESSAGE,
      retryable: true,
    },
  });
}
