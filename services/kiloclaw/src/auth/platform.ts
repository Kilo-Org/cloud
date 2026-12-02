import { timingSafeEqual } from '@kilocode/encryption';
import {
  STS_KILOCLAW_BILLING_LIFECYCLE,
  STS_KILOCLAW_GMAIL_PUSH,
  STS_KILOCLAW_INBOUND_EMAIL_DELIVER,
} from '@kilocode/sts-contracts';
import {
  callerLabel,
  INTERNAL_CALLER_HEADER,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  internalCredentialAcceptance,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import type { Context, Next } from 'hono';
import type { AppEnv, KiloClawEnv } from '../types';

const LEGACY_HEADER = 'x-internal-api-key';
const GMAIL = {
  label: 'gmail_push',
  scope: STS_KILOCLAW_GMAIL_PUSH.scope,
  workloads: ['cloudflare-gmail-push'],
  legacyHeader: LEGACY_HEADER,
};
const BILLING = {
  label: 'billing_lifecycle',
  scope: STS_KILOCLAW_BILLING_LIFECYCLE.scope,
  workloads: ['kiloclaw-billing'],
  legacyHeader: LEGACY_HEADER,
};
const EMAIL = {
  label: 'inbound_email',
  scope: STS_KILOCLAW_INBOUND_EMAIL_DELIVER.scope,
  workloads: ['kiloclaw-inbound-email'],
  legacyHeader: LEGACY_HEADER,
};
const contracts: Partial<Record<string, InternalRouteContract>> = {
  'GET /api/platform/gmail-oidc-email': GMAIL,
  'GET /api/platform/status': GMAIL,
  'GET /api/platform/gateway-token': GMAIL,
  'POST /api/platform/gmail-history-id': GMAIL,
  'POST /api/platform/start-async': BILLING,
  'POST /api/platform/stop': BILLING,
  'POST /api/platform/destroy': BILLING,
  'POST /api/platform/inbound-email': EMAIL,
};

const receiver = createInternalServiceReceiver({
  receiver: 'kiloclaw',
  audience: STS_KILOCLAW_GMAIL_PUSH.audience,
  resourcePath: '/api/platform',
  routes: [GMAIL, BILLING, EMAIL],
});

function receiverEnv(env: KiloClawEnv): InternalReceiverEnv {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: env.KILOCLAW_PLATFORM_STS_AUTH,
    STS_ENVIRONMENT: env.STS_ENVIRONMENT,
    STS_RESOURCE_ORIGIN: env.STS_RESOURCE_ORIGIN,
  };
}

function checkLegacy(c: Context<AppEnv>, label: string): Response | null {
  const secret = c.env.INTERNAL_API_SECRET;
  if (!secret) {
    console.error('[CONFIG] Platform route missing bindings:', 'INTERNAL_API_SECRET');
    return c.json({ error: 'Configuration error' }, 503, { 'Retry-After': '5' });
  }
  const key = c.req.header(LEGACY_HEADER);
  if (!key || !timingSafeEqual(key, secret)) return c.json({ error: 'Forbidden' }, 403);
  observeInternalAuth(
    'kiloclaw',
    label,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER))
  );
  return null;
}

export const platformResourceMetadataPath = receiver.metadataPath;

export function platformResourceMetadata(c: Context<AppEnv>): Response | Promise<Response> {
  return receiver.protectedResourceMetadata(receiverEnv(c.env)) ?? c.notFound();
}

export async function platformApiAuth(c: Context<AppEnv>, next: Next) {
  const request = c.req.raw;
  const route = contracts[`${request.method} ${new URL(request.url).pathname}`];
  const acceptance = internalCredentialAcceptance(c.env.KILOCLAW_PLATFORM_STS_AUTH);
  if (route === undefined || acceptance?.sts === false) {
    // The legacy-only arm of the shared receiver never reads Authorization. A bearer presented
    // here must not dispatch through the legacy credential, even on an unregistered operation.
    if (request.headers.has('authorization')) {
      const headers = { 'cache-control': 'no-store' };
      return request.headers.has(LEGACY_HEADER)
        ? c.json({ error: 'invalid_request' }, 400, headers)
        : c.json({ error: 'Unauthorized' }, 401, headers);
    }
    if (route === undefined) {
      // Uncontracted operations have no STS contract, so only a mode that still accepts the
      // legacy credential may dispatch them; an unsupported mode is a configuration error.
      if (acceptance === null) {
        return c.json({ error: 'server_misconfigured' }, 500, { 'cache-control': 'no-store' });
      }
      if (!acceptance.legacy) {
        return c.json({ error: 'Unauthorized' }, 401, { 'cache-control': 'no-store' });
      }
      return checkLegacy(c, 'platform') ?? next();
    }
  }
  const refused = await receiver.admit(
    request,
    receiverEnv(c.env),
    route,
    async () => checkLegacy(c, route.label),
    { waitUntil: promise => c.executionCtx.waitUntil(promise) }
  );
  return refused ?? next();
}
