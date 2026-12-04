import { createMiddleware } from 'hono/factory';
import type { Context, MiddlewareHandler } from 'hono';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  STS_KILO_CHAT_MESSAGES_POST_AS_USER,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { logger } from './util/logger';
import { readKiloChatSecret } from './secrets';
import { requestContext } from './util/request-context';
import type { AuthContext } from './auth';

/**
 * The STS contract of `POST /internal/v1/post-message-as-user` (design 6.5): the web app's
 * KiloClaw install dispatch posts as the user with a `kilo-chat` service token of this one scope.
 * The authoritative `STS_SCOPE_REGISTRY` registers it under `kilo-chat`, and STS policy grants it
 * only to `web`, in production.
 */
export const POST_AS_USER_STS = STS_KILO_CHAT_MESSAGES_POST_AS_USER;

/** The one STS workload this route accepts; the route repeats the STS policy's grant. */
export const POST_AS_USER_WORKLOAD = 'web';

export const POST_AS_USER_PATH = '/internal/v1/post-message-as-user';

/** Fixed observation and log labels of this route under an STS mode (M186). */
const POST_AS_USER_ROUTE_LABEL = 'post_message_as_user';

/**
 * Which credentials `POST /internal/v1/post-message-as-user` accepts, from
 * `INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT`. The set is closed: a value outside it refuses the
 * route with 500, never a default. Unset or empty means `legacy-only`, the behaviour before phase
 * 4. The setting belongs to that one registered operation (`postMessageAsUserAuth`); every other
 * `/internal/*` request keeps `internalApiMiddleware`, the legacy check, whatever the mode.
 */
export const POST_AS_USER_CREDENTIAL_ACCEPT_MODES = [
  'disabled',
  'legacy-only',
  'legacy-and-sts',
  'sts-only',
] as const;
export type PostAsUserCredentialAcceptMode = (typeof POST_AS_USER_CREDENTIAL_ACCEPT_MODES)[number];

type Acceptance = { legacy: boolean; sts: boolean };

const ACCEPTANCE: Readonly<Record<PostAsUserCredentialAcceptMode, Acceptance>> = {
  disabled: { legacy: false, sts: false },
  'legacy-only': { legacy: true, sts: false },
  'legacy-and-sts': { legacy: true, sts: true },
  'sts-only': { legacy: false, sts: true },
};

/**
 * The credentials `mode` admits, or null when the value is outside the closed set. Production
 * requires STS without a selector; staging keeps the shared-secret profile behind the switch.
 */
export function postAsUserAcceptance(
  mode: string | undefined,
  stsEnvironment?: string
): Acceptance | null {
  const configured = mode === undefined || mode === '' ? 'legacy-only' : mode;
  if (!Object.hasOwn(ACCEPTANCE, configured)) return null;
  // Production requires STS without a selector; only an explicit disable still refuses.
  if (stsEnvironment === 'production' && configured !== 'disabled') {
    return ACCEPTANCE['sts-only'];
  }
  return ACCEPTANCE[configured as PostAsUserCredentialAcceptMode];
}

export const POST_AS_USER_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${POST_AS_USER_PATH}`;

type StsResource = { environment: StsEnvironment; issuer: string; origin: string };

// Staging shares production data and has no STS resource. The origin is never request-derived.
const STS_RESOURCES: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://chat.kiloapps.io',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8808';

function resolveStsResource(
  value: string | undefined,
  configured?: string
): StsResource | 'sts_environment' | 'sts_issuer' | 'resource_origin' {
  const environment = StsEnvironmentSchema.safeParse(value);
  if (!environment.success) return 'sts_environment';
  const issuer = stsIssuerOf(environment.data, configured);
  if (issuer === null) return 'sts_issuer';
  const origin = issuer === LOCAL_STS_ISSUER ? LOCAL_ORIGIN : STS_RESOURCES[environment.data];
  if (origin === undefined) return 'resource_origin';
  return { environment: environment.data, issuer, origin };
}

function resourceMetadataUrl(origin: string): string {
  return `${origin}${POST_AS_USER_RESOURCE_METADATA_PATH}`;
}

/**
 * The Worker's own configuration the route reads. `STS_ENVIRONMENT` is set in `wrangler.jsonc`;
 * the selector stays unset in production, so `postAsUserAcceptance`'s production pin applies.
 */
export type PostAsUserCredentialEnv = {
  INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT?: string;
  /** The one STS environment (`env` claim) accepted. */
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

type InternalEnv = { Bindings: Env; Variables: AuthContext };
type InternalContext = Context<InternalEnv>;

const NO_STORE = { 'cache-control': 'no-store' };

/** The RFC 9728 document for the internal STS route, separate from the user resource. */
export function postAsUserResourceMetadata(c: InternalContext): Response | Promise<Response> {
  const env: Env & PostAsUserCredentialEnv = c.env;
  if (!postAsUserAcceptance(env.INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT, env.STS_ENVIRONMENT)?.sts)
    return c.notFound();
  const resource = resolveStsResource(env.STS_ENVIRONMENT, env.STS_ISSUER);
  if (typeof resource === 'string') return c.notFound();
  return c.json(
    {
      resource: `${resource.origin}${POST_AS_USER_PATH}`,
      authorization_servers: [resource.issuer],
      scopes_supported: [POST_AS_USER_STS.scope],
    },
    200,
    NO_STORE
  );
}

function misconfigured(reason: string): Response {
  logger.error('internal auth misconfigured', { route: POST_AS_USER_ROUTE_LABEL, reason });
  return Response.json({ error: 'Server configuration error' }, { status: 500, headers: NO_STORE });
}

function stsRefused(status: number, reason: string): void {
  // Never the credential or a claim value: the fixed route label, the status and the rule only.
  logger.warn('internal sts refused', { route: POST_AS_USER_ROUTE_LABEL, status, reason });
}

/**
 * The pre-phase-4 check, unchanged: a missing `x-internal-api-key` is refused before any secret
 * read; otherwise the key is compared with `INTERNAL_API_SECRET`. `routeLabel` is `internal` in
 * `legacy-only` (the existing observation line) and the fixed route label under an STS mode.
 * Returns null when admitted, after tagging the request's logs as before.
 */
async function legacyCheck(c: InternalContext, routeLabel: string): Promise<Response | null> {
  const apiKey = c.req.header('x-internal-api-key');
  if (!apiKey) return c.json({ error: 'Forbidden' }, 403);

  let secret: string;
  try {
    secret = await readKiloChatSecret(c.env, 'INTERNAL_API_SECRET', requestContext(c));
  } catch (err) {
    logger.error('Failed to read INTERNAL_API_SECRET', { err: String(err) });
    return c.json({ error: 'Server configuration error' }, 500);
  }
  if (!secret) {
    logger.error('INTERNAL_API_SECRET not configured');
    return c.json({ error: 'Server configuration error' }, 500);
  }

  if (!timingSafeEqual(apiKey, secret)) return c.json({ error: 'Forbidden' }, 403);

  // Design section 9.4, item 9: an accepted shared secret is counted here.
  observeInternalAuth(
    'kilo-chat',
    routeLabel,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );
  logger.setTags({ source: 'internal-api' });
  return null;
}

/**
 * Internal API auth for every `/internal/*` route except the one below: the `x-internal-api-key`
 * header against `INTERNAL_API_SECRET`, called server-to-server by trusted callers (the cloud
 * Next.js web app). The caller passes `userId` etc. in the request body — there is no JWT. A new
 * internal route inherits exactly this check, never an STS scope.
 */
export const internalApiMiddleware = createMiddleware<InternalEnv>(async (c, next) => {
  return (await legacyCheck(c, 'internal')) ?? (await next());
});

/**
 * The auth of the registered `POST /internal/v1/post-message-as-user` operation alone, attached
 * to that operation (routes/internal.ts) ahead of the `/internal/*` legacy middleware, so it
 * guards every request form the handler accepts and no other route. It follows
 * `INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT`; under `legacy-only` (the default) it is exactly
 * `internalApiMiddleware`: same answers, same `internal` label, no verifier, no new header read.
 * The body still names the user, and `postMessageAsUser` still checks the sandbox is theirs.
 *
 * Create it at module scope: it holds one STS verifier per environment, built on the first STS
 * request, so its key set serves every later request of the isolate.
 */
export function createPostMessageAsUserAuth(): MiddlewareHandler<InternalEnv> {
  const verifiers = new Map<string, Verifier<false>>();

  function verifierFor({ environment, issuer, origin }: StsResource): Verifier<false> {
    const key = `${environment}|${issuer}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    const verifier = createVerifier({
      audience: POST_AS_USER_STS.audience,
      environment,
      resourceMetadataUrl: resourceMetadataUrl(origin),
      // No registry override: the default `STS_SCOPE_REGISTRY` decides which scopes exist.
      sts: { issuer, jwks: httpJwksSource(issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  /** The STS check alone; a refusal here is final and never reaches the shared secret. */
  async function stsCheck(c: InternalContext, resource: StsResource): Promise<Response | null> {
    const { origin } = resource;
    const metadata = `resource_metadata="${resourceMetadataUrl(origin)}"`;
    const authorization = c.req.header('Authorization') ?? null;
    if (authorization !== null && c.req.header('x-internal-api-key') !== undefined) {
      // Two credentials: answer neither, so no request is decided by the weaker one.
      stsRefused(400, 'mixed_credentials');
      return Response.json(
        { error: 'invalid_request' },
        {
          status: 400,
          headers: {
            ...NO_STORE,
            'www-authenticate': `Bearer error="invalid_request", ${metadata}`,
          },
        }
      );
    }
    const { scope } = POST_AS_USER_STS;
    const result = await verifierFor(resource).verify(
      authorization,
      { issuer: 'sts', scope },
      { waitUntil: promise => c.executionCtx.waitUntil(promise) }
    );
    if (!result.ok) {
      stsRefused(result.status, result.reason);
      return failureResponse(result);
    }
    const workload = result.caller.kind === 'service' ? result.caller.workload : null;
    if (workload !== POST_AS_USER_WORKLOAD) {
      stsRefused(403, 'workload_not_allowed');
      return Response.json(
        { error: 'insufficient_scope', scope },
        {
          status: 403,
          headers: {
            ...NO_STORE,
            'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", ${metadata}`,
          },
        }
      );
    }
    observeInternalAuth('kilo-chat', POST_AS_USER_ROUTE_LABEL, 'sts', POST_AS_USER_WORKLOAD);
    return null;
  }

  return createMiddleware<InternalEnv>(async (c, next) => {
    const env: Env & PostAsUserCredentialEnv = c.env;
    const acceptance = postAsUserAcceptance(
      env.INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT,
      env.STS_ENVIRONMENT
    );
    if (acceptance === null) return misconfigured('accept_mode');

    // The default: exactly the pre-phase-4 path and label.
    if (acceptance.legacy && !acceptance.sts) {
      return (await legacyCheck(c, 'internal')) ?? (await next());
    }
    if (!acceptance.legacy && !acceptance.sts) return c.json({ error: 'Forbidden' }, 403);

    // An STS bearer arrives only in `Authorization`; the shared secret only in its own header.
    // Without a bearer, `legacy-and-sts` runs the legacy path; `sts-only` never reads the secret.
    if (c.req.header('Authorization') === undefined && acceptance.legacy) {
      return (await legacyCheck(c, POST_AS_USER_ROUTE_LABEL)) ?? (await next());
    }

    const resource = resolveStsResource(env.STS_ENVIRONMENT, env.STS_ISSUER);
    if (typeof resource === 'string') return misconfigured(resource);
    const refused = await stsCheck(c, resource);
    if (refused) return refused;
    logger.setTags({ source: 'internal-api' });
    return next();
  });
}

export const postMessageAsUserAuth = createPostMessageAsUserAuth();
