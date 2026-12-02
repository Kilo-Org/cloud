import {
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  PatLookupRequestSchema,
  UTS_PAT_LOOKUP_SCOPE,
  type UtsEnvironment,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';

type PatTarget = { audience: string; scope: string };
const VERCEL_TARGETS = {
  web: { audience: KILO_API_AUDIENCE, scope: KILO_API_PROFILE_READ_SCOPE },
  'ai-gateway': { audience: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_INFERENCE_SCOPE },
};
const TARGETS: Record<UtsEnvironment, Readonly<Record<string, PatTarget | undefined>>> = {
  production: VERCEL_TARGETS,
  staging: VERCEL_TARGETS,
  development: {},
};

const MAX_BODY_BYTES = 128;
const MAX_AUTHORIZATION_LENGTH = 8192;
// Leave time for the response before the verifier's own five-second lookup deadline.
const DEADLINE_MS = 4500;

type PatLookupDeps = {
  environment: UtsEnvironment;
  callers: ServiceTokenVerifier;
  lookup: (hash: string) => Promise<UtsPatLookupResult>;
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
  deps: PatLookupDeps,
  signal: AbortSignal
): Promise<Response> {
  const caller = await deps.callers(authorization, UTS_PAT_LOOKUP_SCOPE);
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
  const targets = TARGETS[deps.environment];
  const target = Object.hasOwn(targets, caller.workload) ? targets[caller.workload] : undefined;
  if (target === undefined) {
    return jsonResponse({ error: 'access_denied' }, 403);
  }

  const body = PatLookupRequestSchema.safeParse(await readRequest(request, signal));
  signal.throwIfAborted();
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);

  const result = await deps.lookup(body.data.hash);
  if (
    result.status === 'found' &&
    (result.record.audience !== target.audience ||
      result.record.scope !== target.scope ||
      result.record.expiresAt <= Math.floor(Date.now() / 1000))
  ) {
    return lookupResponse({ status: 'not_found' });
  }
  return lookupResponse(result);
}

function lookupResponse(result: UtsPatLookupResult): Response {
  switch (result.status) {
    case 'rate_limited':
    case 'unavailable':
      return jsonResponse(result, result.status === 'rate_limited' ? 429 : 503, {
        'Retry-After': String(result.retryAfterSeconds),
      });
    case 'found':
    case 'not_found':
      return jsonResponse(result, 200);
  }
}

export async function handlePatLookup(request: Request, deps: PatLookupDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (!request.url.startsWith('https://') || request.url.includes('?')) {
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
  try {
    return await Promise.race([
      timeout.promise,
      serve(request, authorization, deps, controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
