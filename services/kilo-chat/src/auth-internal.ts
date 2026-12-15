import { createMiddleware } from 'hono/factory';
import type { Context, MiddlewareHandler } from 'hono';
import { timingSafeEqual } from '@kilocode/encryption';
import { STS_KILO_CHAT_MESSAGES_POST_AS_USER, type StsEnvironment } from '@kilocode/sts-contracts';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
  type LegacyInternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { logger } from './util/logger';
import { readKiloChatInternalApiSecret } from './secrets';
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

/** Fixed observation and log labels of this route (M186). */
const POST_AS_USER_ROUTE_LABEL = 'post_message_as_user';

/** The receiver's route contract: one scope, the one workload, the legacy shared-secret header. */
const POST_AS_USER_ROUTE: LegacyInternalRouteContract = {
  label: POST_AS_USER_ROUTE_LABEL,
  scope: POST_AS_USER_STS.scope,
  workloads: [POST_AS_USER_WORKLOAD],
  legacyHeader: 'x-internal-api-key',
};

export const POST_AS_USER_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${POST_AS_USER_PATH}`;

// Only production has a deployed STS resource. The origin is never request-derived.
const STS_RESOURCES: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://chat.kiloapps.io',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8808';

/**
 * The Worker's own configuration the route reads. `STS_ENVIRONMENT` is set in `wrangler.jsonc`;
 * the selector stays unset in production, and the receiver's production pin then decides.
 */
export type PostAsUserCredentialEnv = InternalReceiverEnv & {
  INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT?: string;
};

/**
 * This route's acceptance of STS before a sender sets the switch, and its production pin: the
 * receiver maps every non-`disabled` selector to `sts-only` when the deployment names production.
 */
const postAsUserReceiver = createInternalServiceReceiver({
  receiver: 'kilo-chat',
  audience: POST_AS_USER_STS.audience,
  resourcePath: POST_AS_USER_PATH,
  resourceOrigins: STS_RESOURCES,
  localOrigin: LOCAL_ORIGIN,
  production: env => env.STS_ENVIRONMENT === 'production',
  routes: [POST_AS_USER_ROUTE],
});

/** The receiver's settings, from this route's own deployment configuration only. */
function receiverEnv(env: Env & PostAsUserCredentialEnv): InternalReceiverEnv {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: env.INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT,
    STS_ENVIRONMENT: env.STS_ENVIRONMENT,
    STS_ISSUER: env.STS_ISSUER,
    STS_ISSUER_SECONDARY: env.STS_ISSUER_SECONDARY,
    STS_RESOURCE_ORIGIN: env.STS_RESOURCE_ORIGIN,
    WORKER_ENV: env.WORKER_ENV,
  };
}

type InternalEnv = { Bindings: Env; Variables: AuthContext };
type InternalContext = Context<InternalEnv>;

/** The RFC 9728 document for the internal STS route, separate from the user resource. */
export function postAsUserResourceMetadata(c: InternalContext): Response | Promise<Response> {
  const env = c.env as Env & PostAsUserCredentialEnv;
  return postAsUserReceiver.protectedResourceMetadata(receiverEnv(env)) ?? c.notFound();
}

/**
 * The pre-phase-4 check, unchanged: a missing `x-internal-api-key` is refused before any secret
 * read; otherwise the key is compared with `INTERNAL_API_SECRET`, which only the local secret
 * profile serves. Returns null when admitted, after tagging the request's logs as before.
 */
async function legacyCheck(c: InternalContext): Promise<Response | null> {
  const apiKey = c.req.header('x-internal-api-key');
  if (!apiKey) return c.json({ error: 'Forbidden' }, 403);

  let secret: string;
  try {
    secret = await readKiloChatInternalApiSecret(c.env);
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
    POST_AS_USER_ROUTE_LABEL,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );
  logger.setTags({ source: 'internal-api' });
  return null;
}

/**
 * The auth of the registered `POST /internal/v1/post-message-as-user` operation, attached to it
 * (routes/internal.ts), so it guards every request form the handler accepts. It follows
 * `INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT` through the shared receiver: under `legacy-only` (the
 * default) it is the shared-secret check under the route's fixed label, with no verifier and no
 * new header read. The body still names the user, and `postMessageAsUser` still checks the sandbox
 * is theirs.
 *
 * Create it at module scope: the receiver holds one STS verifier per environment, built on the
 * first STS request, so its key set serves every later request of the isolate.
 */
export function createPostMessageAsUserAuth(): MiddlewareHandler<InternalEnv> {
  return createMiddleware<InternalEnv>(async (c, next) => {
    const env = c.env as Env & PostAsUserCredentialEnv;
    const refusal = await postAsUserReceiver.admit(
      c.req.raw,
      receiverEnv(env),
      POST_AS_USER_ROUTE,
      () => legacyCheck(c),
      { waitUntil: promise => c.executionCtx.waitUntil(promise) }
    );
    if (refusal !== null) return refusal;
    logger.setTags({ source: 'internal-api' });
    return next();
  });
}

export const postMessageAsUserAuth = createPostMessageAsUserAuth();
