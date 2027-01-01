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
import { fetchWithTimeout } from '@kilocode/worker-utils';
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
import { currentTraceContext, traceHeaders, traceLogFields } from './trace.js';
import { dispatchedKilocodeModelId } from './persistence/model-utils.js';
import type { PersistenceEnv } from './persistence/types.js';

const MODEL_VALIDATION_TIMEOUT_MS = 5_000;
const MODEL_VALIDATION_DEADLINE_MS = MODEL_VALIDATION_TIMEOUT_MS;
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

type RuntimeCatalogToken = {
  token: string | undefined;
  encodedBaseUrl: string | undefined;
  decoded: Record<string, unknown> | null;
  runtimeCredential: boolean;
};

type ModelValidationResult =
  | { type: 'valid'; source: 'official' | 'override' }
  | { type: 'skipped'; source: 'official' }
  | { type: 'unavailable-model'; source: 'official' | 'override' }
  | { type: 'access-denied'; source: 'official' | 'override' }
  | { type: 'validation-unavailable'; source: 'official' | 'override' };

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

type EndpointValidationResult =
  | { type: 'validated'; valid: boolean }
  | { type: 'http-error'; status: number }
  | { type: 'unavailable' };

type ModelValidationFailureCategory =
  | 'fetch-timeout'
  | 'fetch-error'
  | 'invalid-json'
  | 'invalid-schema'
  | 'http-error'
  | 'cooldown';

type FetchWithTimeoutResult =
  | { response: Response; sourceResponse?: Response }
  | { failureCategory: Extract<ModelValidationFailureCategory, 'fetch-timeout' | 'fetch-error'> };

function logValidationAttemptFailure(
  source: 'official' | 'override',
  attempt: number,
  failureCategory: ModelValidationFailureCategory,
  httpStatus?: number
): void {
  logger
    .withFields({
      catalogSource: source,
      attempt,
      failureCategory,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...traceLogFields(currentTraceContext()),
    })
    .warn('Model validation attempt failed');
}

type CachedModelValidationResult = {
  result: Extract<ModelValidationResult, { type: 'valid' }>;
  expiresAt: number;
  runtimeTokenSecret?: string;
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

function runtimeCredentialCacheDigest(
  context: EffectiveCatalogContext,
  runtimeToken: RuntimeCatalogToken
): string {
  if (runtimeToken.runtimeCredential && runtimeToken.decoded) {
    const claims = runtimeToken.decoded;
    const subject = typeof claims.sub === 'string' ? claims.sub : undefined;
    const authorization = claims.runtimeAuthorization;
    if (
      typeof subject === 'string' &&
      typeof authorization === 'object' &&
      authorization !== null
    ) {
      const { id, resourceKind, resourceId } = authorization as Record<string, unknown>;
      if (
        typeof id === 'string' &&
        typeof resourceKind === 'string' &&
        typeof resourceId === 'string'
      ) {
        return sha256Hex(
          JSON.stringify([subject, id, resourceKind, resourceId, claims.organizationId ?? null])
        );
      }
    }
  }
  return sha256Hex(context.token ?? '');
}

function modelValidationCacheKey(
  selectedUrl: string,
  officialUrl: string,
  modelId: string,
  context: EffectiveCatalogContext,
  runtimeToken: RuntimeCatalogToken
): string {
  const tokenDigest = runtimeCredentialCacheDigest(context, runtimeToken);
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

function readModelValidationCache(key: string): CachedModelValidationResult | undefined {
  const entry = modelValidationCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    modelValidationCache.delete(key);
    return undefined;
  }
  // Refresh insertion order so the most recently used entry is evicted last.
  modelValidationCache.delete(key);
  modelValidationCache.set(key, entry);
  return entry;
}

function writeModelValidationCache(
  key: string,
  result: CachedModelValidationResult['result'],
  runtimeTokenSecret?: string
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
    ...(runtimeTokenSecret === undefined ? {} : { runtimeTokenSecret }),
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
  for (const [name, value] of Object.entries(traceHeaders(currentTraceContext()))) {
    headers.set(name, value);
  }
  return headers;
}

async function fetchValidationResponse(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<FetchWithTimeoutResult> {
  let sourceResponse: Response | undefined;
  try {
    const response = await fetchWithTimeout(
      async (input, requestInit) => {
        const fetched = await fetch(input, requestInit);
        sourceResponse = fetched;
        return fetched;
      },
      url,
      init,
      timeoutMs
    );
    return { response, sourceResponse };
  } catch (error) {
    const isTimeout =
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === 'TimeoutError';
    return { failureCategory: isTimeout ? 'fetch-timeout' : 'fetch-error' };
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
  source: 'official' | 'override'
): Promise<EndpointValidationResult> {
  const deadlineAt = Date.now() + MODEL_VALIDATION_DEADLINE_MS;
  let ownCooldownUntil = 0;
  let remainingWaitBudgetMs = MODEL_VALIDATION_RETRY_WAIT_BUDGET_MS;

  const remainingDeadlineMs = (): number => Math.max(0, deadlineAt - Date.now());

  const recordCooldown = (cooldownMs: number, now: number): void => {
    recordRateLimitCooldown(url, cooldownMs, now);
    ownCooldownUntil = Math.max(ownCooldownUntil, now + cooldownMs);
  };

  const waitForRetry = async (delayMs: number): Promise<boolean> => {
    if (delayMs > remainingDeadlineMs()) {
      return false;
    }
    remainingWaitBudgetMs = Math.max(0, remainingWaitBudgetMs - delayMs);
    await waitBeforeValidationRetry(delayMs);
    return true;
  };

  for (let attempt = 0; attempt < MODEL_VALIDATION_MAX_ATTEMPTS; attempt += 1) {
    const now = Date.now();
    const cooldownUntil = activeRateLimitCooldownUntil(url, now);
    if (cooldownUntil > ownCooldownUntil) {
      logValidationAttemptFailure(source, attempt + 1, 'cooldown');
      return { type: 'unavailable' };
    }

    const remainingAttemptMs = remainingDeadlineMs();
    if (remainingAttemptMs <= 0) {
      logValidationAttemptFailure(source, attempt + 1, 'fetch-timeout');
      return { type: 'unavailable' };
    }

    const fetched = await fetchValidationResponse(
      url,
      init,
      Math.min(MODEL_VALIDATION_TIMEOUT_MS, remainingAttemptMs)
    );
    if ('failureCategory' in fetched) {
      logValidationAttemptFailure(source, attempt + 1, fetched.failureCategory);
      if (attempt < MODEL_VALIDATION_MAX_ATTEMPTS - 1) {
        if (!(await waitForRetry(boundedJitteredBackoffMs(attempt)))) {
          return { type: 'unavailable' };
        }
      }
      continue;
    }
    const response = fetched.response;

    const responseNow = Date.now();
    const retryAfterMs =
      response.status === 429 || response.status === 503
        ? parseRetryAfterMs(response.headers.get('retry-after'), responseNow)
        : undefined;

    if (!response.ok) {
      logValidationAttemptFailure(source, attempt + 1, 'http-error', response.status);
      try {
        await response.body?.cancel();
      } catch {
        // The body may be null or already closed.
      }
      if (fetched.sourceResponse && fetched.sourceResponse !== response) {
        try {
          void fetched.sourceResponse.body?.cancel().catch(() => undefined);
        } catch {
          // The body may be null, locked, or already closed.
        }
      }
      if (!isTransientValidationStatus(response.status)) {
        return { type: 'http-error', status: response.status };
      }

      let cooldownMs: number | undefined;
      let delayMs: number | undefined;

      if (retryAfterMs !== undefined) {
        cooldownMs = retryAfterMs;
        if (attempt < MODEL_VALIDATION_MAX_ATTEMPTS - 1) {
          if (retryAfterMs > remainingWaitBudgetMs) {
            recordCooldown(cooldownMs, responseNow);
            return { type: 'unavailable' };
          }
          delayMs = retryAfterMs + boundedPositiveJitterMs();
        }
      } else if (response.status === 429) {
        delayMs = boundedJitteredBackoffMs(attempt);
        cooldownMs = delayMs;
      } else if (attempt < MODEL_VALIDATION_MAX_ATTEMPTS - 1) {
        delayMs = boundedJitteredBackoffMs(attempt);
      }

      if (cooldownMs !== undefined) {
        recordCooldown(cooldownMs, responseNow);
      }
      if (attempt >= MODEL_VALIDATION_MAX_ATTEMPTS - 1 || delayMs === undefined) {
        continue;
      }
      if (!(await waitForRetry(delayMs))) {
        return { type: 'unavailable' };
      }
      continue;
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      logValidationAttemptFailure(source, attempt + 1, 'invalid-json');
      if (attempt < MODEL_VALIDATION_MAX_ATTEMPTS - 1) {
        if (!(await waitForRetry(boundedJitteredBackoffMs(attempt)))) {
          return { type: 'unavailable' };
        }
      }
      continue;
    }

    const parsed = officialValidationResponseSchema.safeParse(body);
    if (parsed.success) {
      return { type: 'validated', valid: parsed.data.valid };
    }
    logValidationAttemptFailure(source, attempt + 1, 'invalid-schema');
    if (attempt < MODEL_VALIDATION_MAX_ATTEMPTS - 1) {
      if (!(await waitForRetry(boundedJitteredBackoffMs(attempt)))) {
        return { type: 'unavailable' };
      }
    }
  }

  return { type: 'unavailable' };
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
  context: EffectiveCatalogContext
): Promise<ModelValidationResult> {
  const result = await validateEndpoint(
    validationUrl,
    {
      method: 'POST',
      headers: requestHeaders(context),
      ...(context.runtimeCredential ? { redirect: 'manual' as const } : {}),
      body: JSON.stringify({ modelId }),
    },
    source
  );
  if (result.type === 'unavailable') {
    return { type: 'validation-unavailable', source };
  }
  if (result.type === 'http-error') {
    if (source === 'official' && result.status === 404 && !context.runtimeCredential)
      return { type: 'skipped', source: 'official' };
    if (result.status === 401 && context.runtimeCredential) {
      return { type: 'access-denied', source };
    }
    if (result.status === 401 && (context.token || context.organizationId)) {
      return validateFromSource(
        publicOfficialUrl,
        publicOfficialUrl,
        'official',
        modelId,
        anonymousCatalogContext(context.feature)
      );
    }
    if (result.status === 403) return { type: 'access-denied', source };
    return { type: 'validation-unavailable', source };
  }
  return result.valid ? { type: 'valid', source } : { type: 'unavailable-model', source };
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

function decodeRuntimeCatalogToken(rawToken: string | undefined): RuntimeCatalogToken {
  if (!rawToken) {
    return {
      token: rawToken,
      encodedBaseUrl: undefined,
      decoded: null,
      runtimeCredential: false,
    };
  }
  const encodedBaseUrl = catalogBaseUrlEncodedInToken(rawToken);
  const token = encodedBaseUrl ? rawToken.slice(rawToken.lastIndexOf(':') + 1) : rawToken;
  const decodedValue = jwt.decode(token);
  const decoded =
    typeof decodedValue === 'object' && decodedValue !== null
      ? (decodedValue as Record<string, unknown>)
      : null;
  return {
    token,
    encodedBaseUrl,
    decoded,
    runtimeCredential: decoded !== null && 'runtimeAuthorization' in decoded,
  };
}

// Decoding only selects the stricter path; every claim used to issue proof is verified below.
async function verifyRuntimeCatalogToken(
  env: ModelValidationEnv,
  context: EffectiveCatalogContext,
  runtimeToken: RuntimeCatalogToken,
  secret: string
) {
  const deny = () =>
    new TRPCError({ code: 'FORBIDDEN', message: 'Model catalog authentication unavailable' });
  const token = runtimeToken.token;
  if (!token) throw deny();
  const audience = modelValidationAudience(env, context.organizationId);
  const verified = await verifyKiloTokenForPolicy(token, secret, { audience, mode: 'required' });
  if (verified.claims.organizationId !== context.organizationId) throw deny();
  const authorization = verified.claims.runtimeAuthorization;
  if (!authorization || authorization.resourceKind !== 'cloud-agent-next') throw deny();
  return { audience, verified, authorization };
}

async function runtimeTokenMatchesCachedSecret(
  env: ModelValidationEnv,
  context: EffectiveCatalogContext,
  runtimeToken: RuntimeCatalogToken,
  secret: string | undefined
): Promise<boolean> {
  if (!secret) return false;
  try {
    await verifyRuntimeCatalogToken(env, context, runtimeToken, secret);
    return true;
  } catch {
    return false;
  }
}

async function attestCatalogContext(
  env: ModelValidationEnv,
  context: EffectiveCatalogContext,
  selectedUrl: string,
  officialUrl: string,
  runtimeToken: RuntimeCatalogToken,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  if (!context.token || !runtimeToken.runtimeCredential) return undefined;
  const deny = () =>
    new TRPCError({ code: 'FORBIDDEN', message: 'Model catalog authentication unavailable' });
  // Only the exact configured backend route may receive a runtime proof or bearer.
  if (runtimeToken.encodedBaseUrl || selectedUrl !== officialUrl) throw deny();
  const token = runtimeToken.token;
  if (!token) throw deny();
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret) throw deny();
  try {
    const { audience, verified, authorization } = await verifyRuntimeCatalogToken(
      env,
      context,
      runtimeToken,
      secret
    );
    context.proof = await issueRuntimeProxyAttestation({
      secret,
      audience,
      userId: verified.userId,
      authorizationId: authorization.id,
      resourceId: authorization.resourceId,
      bearer: token,
    });
    return secret;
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
  const runtimeToken = decodeRuntimeCatalogToken(context.token);
  context.runtimeCredential = runtimeToken.runtimeCredential;
  const officialUrl = officialValidationUrl(input.env, context.organizationId);
  const publicOfficialUrl = context.organizationId
    ? officialValidationUrl(input.env, undefined)
    : officialUrl;
  const tokenSelectedBaseUrl = runtimeToken.encodedBaseUrl;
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
  if (context.runtimeCredential && (runtimeToken.encodedBaseUrl || selectedUrl !== officialUrl)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Model catalog authentication unavailable',
    });
  }
  const cacheKey = modelValidationCacheKey(
    selectedUrl,
    officialUrl,
    modelId,
    context,
    runtimeToken
  );
  const cached = readModelValidationCache(cacheKey);
  let result: ModelValidationResult | undefined;
  if (cached) {
    if (!context.runtimeCredential) {
      result = cached.result;
    } else if (
      await runtimeTokenMatchesCachedSecret(
        input.env,
        context,
        runtimeToken,
        cached.runtimeTokenSecret
      )
    ) {
      result = cached.result;
    } else {
      modelValidationCache.delete(cacheKey);
    }
  }
  if (!result) {
    const runtimeTokenSecret = await attestCatalogContext(
      input.env,
      context,
      selectedUrl,
      officialUrl,
      runtimeToken,
      input.ctx
    );
    result = await validateFromSource(selectedUrl, publicOfficialUrl, source, modelId, context);
    if (result.type === 'valid') {
      writeModelValidationCache(cacheKey, result, runtimeTokenSecret);
    }
  }
  const fields = {
    procedure: input.procedure,
    catalogSource: result.source,
    organizationPresent: Boolean(context.organizationId),
    model: modelId,
    responseClass: result.type,
    elapsedMs: Date.now() - startTime,
    ...traceLogFields(currentTraceContext()),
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
