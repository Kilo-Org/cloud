import {
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_SANDBOX_PAT_LOOKUP,
} from '@kilocode/sts-contracts';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  PatLookupRequestSchema,
  SANDBOX_V1_SCOPES,
  UTS_SANDBOX_WORKLOAD,
  type UtsBotKeyLookupResult,
  type UtsEnvironment,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import type { PatLookupTarget } from '../db/lookups';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { patRecordIsLive, patTouchFailure } from './last-used';

export const INFERENCE_TARGET = {
  audience: KILO_GATEWAY_AUDIENCE,
  scope: KILO_GATEWAY_INFERENCE_SCOPE,
};

/**
 * What the `/v1` lookup may resolve: the sandbox audience and one of its three capabilities. An
 * inference PAT is outside this target and answers `not_found`, exactly as an unknown hash does.
 */
export const SANDBOX_V1_PAT_TARGET = {
  audience: 'cloud-agent-next',
  scopes: [SANDBOX_V1_SCOPES.read, SANDBOX_V1_SCOPES.use, SANDBOX_V1_SCOPES.config],
} as const;
const SANDBOX_V1_WORKLOAD = UTS_SANDBOX_WORKLOAD;

const MAX_BODY_BYTES = 128;
const MAX_AUTHORIZATION_LENGTH = 8192;
// Leave time for the response before the verifier's own five-second lookup deadline.
const DEADLINE_MS = 4500;

/**
 * One lookup answer, whichever credential kind asked: a live record, a miss, or the two retryable
 * statuses. `id` names the credential whose display-only `last_used_at` the route may touch, and
 * `live` is evaluated on the record the store returned.
 */
type LookupAnswer =
  | { status: 'found'; id: string; live: boolean; record: unknown }
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable'; retryAfterSeconds: number };

type LookupDeps = {
  environment: UtsEnvironment;
  callers: ServiceTokenVerifier;
  /** The one STS scope a caller's service token must carry. */
  scope: string;
  /**
   * Maps each admitted STS caller workload to the scope target its lookups may resolve. A workload
   * absent from this map is refused with 403; a credential carrying no scope in that target answers
   * `not_found`.
   */
  targetsByWorkload: Readonly<Record<string, PatLookupTarget>>;
  /**
   * A local run reaches its own UTS over plain loopback HTTP. The bot-key, unified PAT, and
   * legacy sandbox PAT lookup routes set it in development only; a deployed route keeps the
   * HTTPS-only boundary.
   */
  allowLocalDevelopment?: boolean;
  /** Schedules the display-only `last_used_at` touch; it must not delay or fail the answer. */
  touch?: (id: string) => void;
  lookup: (hash: string, target: PatLookupTarget) => Promise<LookupAnswer>;
};

async function readRequest(request: Request, signal: AbortSignal): Promise<unknown> {
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES, signal);
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function serve(
  request: Request,
  authorization: string,
  deps: LookupDeps,
  signal: AbortSignal
): Promise<Response> {
  const caller = await deps.callers(authorization, deps.scope);
  signal.throwIfAborted();
  switch (caller.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    case 'insufficient_scope':
    case 'workload_refused':
      return jsonResponse({ error: 'access_denied' }, 403);
    case 'unavailable':
      return lookupResponse(caller);
  }
  const target = Object.hasOwn(deps.targetsByWorkload, caller.workload)
    ? deps.targetsByWorkload[caller.workload]
    : undefined;
  if (
    (deps.environment === 'development' && deps.allowLocalDevelopment !== true) ||
    target === undefined
  ) {
    return jsonResponse({ error: 'access_denied' }, 403);
  }

  const body = PatLookupRequestSchema.safeParse(await readRequest(request, signal));
  signal.throwIfAborted();
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);

  const result = await deps.lookup(body.data.hash, target);
  if (result.status === 'found') {
    if (!result.live) return lookupResponse({ status: 'not_found' });
    // A request past its deadline answers 503 from the race above; it must not record a use.
    if (!signal.aborted) {
      try {
        deps.touch?.(result.id);
      } catch (error) {
        patTouchFailure(error);
      }
    }
  }
  return lookupResponse(result);
}

function lookupResponse(result: LookupAnswer): Response {
  switch (result.status) {
    case 'rate_limited':
    case 'unavailable':
      return jsonResponse(result, result.status === 'rate_limited' ? 429 : 503, {
        'Retry-After': String(result.retryAfterSeconds),
      });
    case 'found':
      return jsonResponse({ status: 'found', record: result.record }, 200);
    case 'not_found':
      return jsonResponse({ status: 'not_found' }, 200);
  }
}

/** A development-only loopback origin: 127.0.0.1, [::1] or localhost, over plain HTTP. */
function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

async function handleLookup(request: Request, deps: LookupDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const loopback =
    deps.allowLocalDevelopment === true &&
    deps.environment === 'development' &&
    isLoopbackUrl(request.url);
  if ((!request.url.startsWith('https://') && !loopback) || request.url.includes('?')) {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  const authorization = request.headers.get('authorization');
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) {
    return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }

  const controller = new AbortController();
  const timeout = Promise.withResolvers<Response>();
  const timer = setTimeout(() => {
    timeout.resolve(lookupResponse({ status: 'unavailable', retryAfterSeconds: 2 }));
    controller.abort();
  }, DEADLINE_MS);
  const work = serve(request, authorization, deps, controller.signal);
  void work.catch(() => undefined);
  try {
    return await Promise.race([timeout.promise, work]);
  } finally {
    clearTimeout(timer);
  }
}

/** The PAT and Sandbox PAT lookup routes' one body: a caller check and a `last_used_at` touch. */
type PatLookupRoute = {
  environment: UtsEnvironment;
  callers: ServiceTokenVerifier;
  lookup: (hash: string, target: PatLookupTarget) => Promise<UtsPatLookupResult>;
  touch?: (patId: string) => void;
};

/**
 * One PAT lookup route: the caller's STS scope and workload, the audience and scopes its statement
 * filters on, and whether a development run may reach its own UTS over loopback HTTP.
 */
async function patLookup(
  request: Request,
  deps: PatLookupRoute,
  route: {
    scope: string;
    targetsByWorkload: Readonly<Record<string, PatLookupTarget>>;
    allowLocalDevelopment: boolean;
  }
): Promise<Response> {
  return await handleLookup(request, {
    environment: deps.environment,
    callers: deps.callers,
    scope: route.scope,
    targetsByWorkload: route.targetsByWorkload,
    ...(route.allowLocalDevelopment ? { allowLocalDevelopment: true } : {}),
    ...(deps.touch === undefined ? {} : { touch: deps.touch }),
    lookup: async (hash, target) => {
      const result = await deps.lookup(hash, target);
      return result.status === 'found'
        ? {
            status: 'found',
            id: result.record.patId,
            live: patRecordIsLive(result.record, Date.now()),
            record: result.record,
          }
        : result;
    },
  });
}

/**
 * Unified PAT lookup route (`POST /internal/pats/lookup`): STS-authenticated, scoping the lookup
 * target strictly by the verified caller workload so every PAT-accepting service shares one route
 * without resolving another service's scopes.
 */
export const UNIFIED_PAT_LOOKUP_TARGETS: Readonly<Record<string, PatLookupTarget>> = {
  'ai-gateway': INFERENCE_TARGET,
  [SANDBOX_V1_WORKLOAD]: SANDBOX_V1_PAT_TARGET,
};

export async function handlePatLookup(request: Request, deps: PatLookupRoute): Promise<Response> {
  return await patLookup(request, deps, {
    scope: STS_UTS_PAT_LOOKUP.scope,
    targetsByWorkload: UNIFIED_PAT_LOOKUP_TARGETS,
    allowLocalDevelopment: deps.environment === 'development',
  });
}

/**
 * Legacy `/internal/sandbox-pats/lookup` alias retained during expand-and-contract until Stage 4
 * retires it after `cloud-agent-next` cuts over to `/internal/pats/lookup`.
 */
export async function handleSandboxPatLookup(
  request: Request,
  deps: PatLookupRoute
): Promise<Response> {
  return await patLookup(request, deps, {
    scope: STS_UTS_SANDBOX_PAT_LOOKUP.scope,
    targetsByWorkload: { [SANDBOX_V1_WORKLOAD]: SANDBOX_V1_PAT_TARGET },
    allowLocalDevelopment: deps.environment === 'development',
  });
}

/** The org bot key lookup route: STS `ai-gateway` only, one inference target. */
export async function handleBotKeyLookup(
  request: Request,
  deps: {
    environment: UtsEnvironment;
    callers: ServiceTokenVerifier;
    lookup: (hash: string, target: PatLookupTarget) => Promise<UtsBotKeyLookupResult>;
    touch?: (botKeyId: string) => void;
  }
): Promise<Response> {
  return await handleLookup(request, {
    environment: deps.environment,
    callers: deps.callers,
    scope: STS_UTS_BOT_KEY_LOOKUP.scope,
    targetsByWorkload: { 'ai-gateway': INFERENCE_TARGET },
    allowLocalDevelopment: deps.environment === 'development',
    ...(deps.touch === undefined ? {} : { touch: deps.touch }),
    lookup: async (hash, target) => {
      const result = await deps.lookup(hash, target);
      return result.status === 'found'
        ? {
            status: 'found',
            id: result.record.botKeyId,
            live: result.record.validUntil > Math.floor(Date.now() / 1000),
            record: result.record,
          }
        : result;
    },
  });
}
