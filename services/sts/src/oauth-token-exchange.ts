import {
  AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN,
  CODE_REVIEW_PRODUCTION_ORIGIN,
  CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN,
  EVENT_SERVICE_PRODUCTION_ORIGIN,
  GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  LOCAL_STS_BASE_PORT,
  MODEL_EVAL_INGEST_PRODUCTION_ORIGIN,
  O11Y_LOCAL_HOST,
  O11Y_LOCAL_ORIGIN,
  O11Y_LOCAL_PORT,
  O11Y_PRODUCTION_ORIGIN,
  PAGES_DEV_PRODUCTION_ORIGIN,
  PAGES_PRODUCTION_ORIGIN,
  SESSION_INGEST_PRODUCTION_ORIGIN,
  SESSION_SYNC_PRODUCTION_ORIGIN,
  USAGE_INGEST_PRODUCTION_ORIGIN,
  ScopeSchema,
  scopeAudience,
  type MintResult,
} from '@kilocode/sts-contracts';
import { recordDenial } from './audit/denials';
import { TOKEN_REQUEST_MAX_BODY_BYTES, VERIFIER_RETRY_AFTER_SECONDS } from './constants';
import type { Env, StsConfig } from './env';
import type { IdentityVerifier } from './identity/verify';
import { OAUTH_TOKEN_EXCHANGE_GRANT_TYPE } from './metadata';
import { serveMint, type MintAuthority } from './tokens/mint';
import type { BodyReadResult } from './types';

/**
 * RFC 8693 OAuth 2.0 Token Exchange facade at `POST /oauth/token`.
 *
 * Accepts a form-encoded token exchange presenting a provider OIDC JWT (`subject_token`) for one
 * STS `{ audience, scope }` and delegates verification, policy evaluation, signing, and audit
 * logging to the exact same `IdentityVerifier` + `serveMint` pipeline as `POST /v1/token`.
 * Internal callers keep using `POST /v1/token` for 1-to-8 batch mints in a single signer hop.
 */

export const OAUTH_TOKEN_TYPE_ID_TOKEN = 'urn:ietf:params:oauth:token-type:id_token';
export const OAUTH_TOKEN_TYPE_JWT = 'urn:ietf:params:oauth:token-type:jwt';
export const OAUTH_TOKEN_TYPE_ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';

const ALLOWED_SUBJECT_TOKEN_TYPES = new Set([OAUTH_TOKEN_TYPE_ID_TOKEN, OAUTH_TOKEN_TYPE_JWT]);
const RESOURCE_PREFIX = 'urn:kilo:service:';

function oauthJson(
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      pragma: 'no-cache',
      ...extraHeaders,
    },
  });
}

function oauthError(
  error:
    | 'invalid_request'
    | 'invalid_grant'
    | 'invalid_scope'
    | 'invalid_target'
    | 'unsupported_grant_type'
    | 'temporarily_unavailable',
  status: number,
  description: string,
  extraHeaders?: Record<string, string>
): Response {
  return oauthJson({ error, error_description: description }, status, extraHeaders);
}

type SingleParam =
  | { status: 'absent' }
  | { status: 'present'; value: string }
  | { status: 'repeated' };

function singleParam(params: URLSearchParams, name: string): SingleParam {
  const raw = params.getAll(name);
  if (raw.length > 1) return { status: 'repeated' };
  if (raw.length === 0 || raw[0] === '') return { status: 'absent' };
  return { status: 'present', value: raw[0] };
}

function isFormContentType(value: string | null): boolean {
  if (value === null) return false;
  return value.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded';
}

const AUDIENCE_PRODUCTION_ORIGINS = {
  'git-token-service': GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  'event-service': EVENT_SERVICE_PRODUCTION_ORIGIN,
  'session-sync': SESSION_SYNC_PRODUCTION_ORIGIN,
  'session-ingest': SESSION_INGEST_PRODUCTION_ORIGIN,
  'usage-ingest': USAGE_INGEST_PRODUCTION_ORIGIN,
  'model-eval-ingest': MODEL_EVAL_INGEST_PRODUCTION_ORIGIN,
  'cloud-agent-next': CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN,
  'code-review': CODE_REVIEW_PRODUCTION_ORIGIN,
  pages: PAGES_PRODUCTION_ORIGIN,
  'pages-dev': PAGES_DEV_PRODUCTION_ORIGIN,
  o11y: O11Y_PRODUCTION_ORIGIN,
  'ai-gateway-secure-proxy': AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN,
} as const;

function localO11yOriginForIssuer(stsIssuer: string): string | null {
  let issuer: URL;
  try {
    issuer = new URL(stsIssuer);
  } catch {
    return null;
  }
  if (issuer.protocol !== 'http:' || issuer.hostname !== O11Y_LOCAL_HOST) return null;
  const port = Number(issuer.port);
  if (!Number.isInteger(port) || port < LOCAL_STS_BASE_PORT) return null;
  const offset = port - LOCAL_STS_BASE_PORT;
  if (offset > 5000) return null;
  return `http://${O11Y_LOCAL_HOST}:${O11Y_LOCAL_PORT + offset}`;
}

function matchesAudienceTarget(
  value: string,
  audience: string,
  stsIssuer: string,
  environment: StsConfig['environment']
): boolean {
  if (value === audience || value === `${RESOURCE_PREFIX}${audience}`) return true;
  if (audience === 'sts' && value === stsIssuer) return true;
  if (
    Object.hasOwn(AUDIENCE_PRODUCTION_ORIGINS, audience) &&
    value === AUDIENCE_PRODUCTION_ORIGINS[audience as keyof typeof AUDIENCE_PRODUCTION_ORIGINS]
  ) {
    return true;
  }
  if (audience !== 'o11y' || environment !== 'development') return false;
  return value === O11Y_LOCAL_ORIGIN || value === localO11yOriginForIssuer(stsIssuer);
}

export async function handleOAuthTokenExchange(params: {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  config: StsConfig;
  authority: MintAuthority;
  verifier: IdentityVerifier;
  readBody: (request: Request, limit: number) => Promise<BodyReadResult>;
}): Promise<Response> {
  const { request, env, ctx, config, authority, verifier } = params;
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { allow: 'POST' });
  }
  if (new URL(request.url).search !== '') {
    return oauthError('invalid_request', 400, 'send token exchange parameters in the form body');
  }
  if (!isFormContentType(request.headers.get('content-type'))) {
    return oauthError(
      'invalid_request',
      400,
      'content-type must be application/x-www-form-urlencoded'
    );
  }

  const raw = await params.readBody(request, TOKEN_REQUEST_MAX_BODY_BYTES);
  if (raw.status === 'timed_out') {
    return oauthError('invalid_request', 408, 'request body timed out');
  }
  if (raw.status === 'too_large') {
    return oauthError('invalid_request', 413, 'request body is too large');
  }

  const form = new URLSearchParams(raw.text);
  const grantType = singleParam(form, 'grant_type');
  if (grantType.status !== 'present') {
    return oauthError('invalid_request', 400, 'grant_type is required once');
  }
  if (grantType.value !== OAUTH_TOKEN_EXCHANGE_GRANT_TYPE) {
    return oauthError(
      'unsupported_grant_type',
      400,
      `grant_type must be ${OAUTH_TOKEN_EXCHANGE_GRANT_TYPE}`
    );
  }
  if (
    singleParam(form, 'actor_token').status !== 'absent' ||
    singleParam(form, 'actor_token_type').status !== 'absent'
  ) {
    return oauthError('invalid_request', 400, 'actor_token is not supported');
  }
  const requestedTokenType = singleParam(form, 'requested_token_type');
  if (
    requestedTokenType.status === 'repeated' ||
    (requestedTokenType.status === 'present' &&
      requestedTokenType.value !== OAUTH_TOKEN_TYPE_ACCESS_TOKEN)
  ) {
    return oauthError(
      'invalid_request',
      400,
      `requested_token_type must be ${OAUTH_TOKEN_TYPE_ACCESS_TOKEN}`
    );
  }
  const subjectToken = singleParam(form, 'subject_token');
  const subjectTokenType = singleParam(form, 'subject_token_type');
  if (subjectToken.status !== 'present' || subjectTokenType.status !== 'present') {
    return oauthError(
      'invalid_request',
      400,
      'subject_token and subject_token_type are required once'
    );
  }
  if (!ALLOWED_SUBJECT_TOKEN_TYPES.has(subjectTokenType.value)) {
    return oauthError('invalid_request', 400, 'subject_token_type must be id_token or jwt');
  }

  const scopeParam = singleParam(form, 'scope');
  if (scopeParam.status !== 'present') {
    return oauthError('invalid_request', 400, 'scope is required once');
  }
  const parsedScope = ScopeSchema.safeParse(scopeParam.value);
  if (!parsedScope.success) {
    return oauthError('invalid_scope', 400, 'scope must name one STS scope');
  }
  const scope = parsedScope.data;
  const audience = scopeAudience(scope);

  const audienceParam = singleParam(form, 'audience');
  if (audienceParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'audience must not be repeated');
  }
  if (
    audienceParam.status === 'present' &&
    !matchesAudienceTarget(audienceParam.value, audience, config.issuer, config.environment)
  ) {
    return oauthError('invalid_target', 400, 'audience must match the requested scope audience');
  }
  const resourceParam = singleParam(form, 'resource');
  if (resourceParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'resource must not be repeated');
  }
  if (
    resourceParam.status === 'present' &&
    !matchesAudienceTarget(resourceParam.value, audience, config.issuer, config.environment)
  ) {
    return oauthError('invalid_target', 400, 'resource must match the requested scope audience');
  }

  const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
  const started = performance.now();
  const outcome = await verifier.verify(subjectToken.value);
  if (outcome.status === 'unavailable') {
    console.warn('sts: oauth token request refused: provider lookup failed', {
      stage: outcome.stage,
      outcome: outcome.outcome,
      issuer: config.issuer,
      elapsedMs: Math.round(performance.now() - started),
      retryAfterSeconds: VERIFIER_RETRY_AFTER_SECONDS,
    });
    return oauthError(
      'temporarily_unavailable',
      503,
      'identity provider keys are temporarily unavailable',
      { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS) }
    );
  }
  if (outcome.status === 'denied') {
    if (outcome.subject === undefined) {
      console.warn('sts: oauth token request refused: token not verified', {
        environment: config.environment,
        reason: outcome.reason,
      });
    } else {
      recordDenial(env, config, waitUntil, {
        kind: 'token',
        channel: 'http',
        reason: outcome.reason,
        actor: outcome.subject.actor,
        claims: { provider: outcome.subject.provider, ...outcome.subject.claims },
      });
    }
    return oauthError('invalid_grant', 400, 'subject_token was rejected');
  }

  const mintResult: MintResult = await serveMint(env, config, {
    caller: {
      channel: 'http',
      workload: outcome.workload,
      identity: outcome.provider,
      attestationExp: outcome.attestationExp,
      claims: { provider: outcome.provider },
    },
    request: { tokens: [{ audience, scope }] },
    waitUntil,
    authority,
  });

  if (mintResult.status === 'unavailable') {
    return oauthError('temporarily_unavailable', 503, 'token signer is temporarily unavailable', {
      'retry-after': String(mintResult.retryAfterSeconds),
    });
  }
  if (mintResult.status === 'identity_rejected') {
    return oauthError('invalid_grant', 400, 'caller identity was rejected');
  }
  if (mintResult.status === 'invalid_request') {
    return oauthError('invalid_request', 400, 'invalid token request');
  }

  const [entry] = mintResult.tokens;
  if (entry === undefined) {
    return oauthError('temporarily_unavailable', 503, 'no token entry returned');
  }
  if (entry.status === 'denied') {
    switch (entry.reason) {
      case 'unknown_scope':
      case 'scope_not_allowed':
        return oauthError('invalid_scope', 400, `scope denied: ${entry.reason}`);
      case 'audience_not_allowed':
        return oauthError('invalid_target', 400, 'audience is not allowed for this workload');
      case 'unknown_workload':
      case 'attestation_expiring':
        return oauthError('invalid_grant', 400, `grant denied: ${entry.reason}`);
    }
  }

  const expiresIn = Math.max(1, entry.expiresAt - Math.floor(Date.now() / 1000));
  return oauthJson(
    {
      access_token: entry.token,
      issued_token_type: OAUTH_TOKEN_TYPE_ACCESS_TOKEN,
      token_type: 'Bearer',
      expires_in: expiresIn,
      scope: entry.scope,
    },
    200
  );
}
