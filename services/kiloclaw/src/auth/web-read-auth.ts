import {
  STS_ISSUERS,
  STS_KILOCLAW_INSTANCE_STATUS_READ,
  STS_KILOCLAW_OPENCLAW_EXPORT_READ,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource } from '@kilocode/verify';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import type { Context, Next } from 'hono';
import type { AppEnv } from '../types';
import { internalApiMiddleware } from './middleware';

const RESOURCE_ORIGIN = 'https://claw.kiloclaw.ai';
const RESOURCE_PATH = '/api/platform';
export const KILOCLAW_WEB_READ_METADATA_PATH = `/.well-known/oauth-protected-resource${RESOURCE_PATH}`;
const METADATA_URL = `${RESOURCE_ORIGIN}${KILOCLAW_WEB_READ_METADATA_PATH}`;

const issuer = STS_ISSUERS.production;
const verifier = createVerifier({
  audience: 'kiloclaw',
  environment: 'production',
  resourceMetadataUrl: METADATA_URL,
  sts: { issuer, jwks: httpJwksSource(issuer) },
});

function routeGrant(method: string, path: string) {
  if ((method === 'GET' || method === 'HEAD') && path === '/api/platform/status') {
    return { scope: STS_KILOCLAW_INSTANCE_STATUS_READ.scope, route: 'instance_status_read' };
  }
  if (method === 'POST' && path === '/api/platform/files/export-openclaw-workspace') {
    return { scope: STS_KILOCLAW_OPENCLAW_EXPORT_READ.scope, route: 'openclaw_export_read' };
  }
  return null;
}

function selection(c: Context<AppEnv>) {
  const grant = routeGrant(c.req.method, c.req.path);
  if (grant === null) return { kind: 'legacy' } as const;
  switch (c.env.KILOCLAW_WEB_READ_RECEIVER_AUTH) {
    case undefined:
    case '':
    case 'legacy':
      return { kind: 'legacy' } as const;
    case 'dual':
      if (!c.req.header('authorization')) return { kind: 'legacy' } as const;
      break;
    case 'sts':
      break;
    default:
      return { kind: 'unavailable' } as const;
  }
  return c.env.WORKER_ENV === 'production'
    ? ({ kind: 'sts', grant } as const)
    : ({ kind: 'unavailable' } as const);
}

export function requiresLegacyPlatformCredential(c: Context<AppEnv>): boolean {
  return selection(c).kind === 'legacy';
}

export async function platformApiAuthorization(c: Context<AppEnv>, next: Next) {
  const match = selection(c);
  if (match.kind === 'legacy') return internalApiMiddleware(c, next);
  if (match.kind === 'unavailable') return c.json({ error: 'Service unavailable' }, 503);
  if (c.req.raw.headers.has('authorization') && c.req.raw.headers.has('x-internal-api-key')) {
    return c.json({ error: 'invalid_request' }, 400);
  }

  const result = await verifier.verify(
    c.req.raw,
    { issuer: 'sts', scope: match.grant.scope },
    { waitUntil: promise => c.executionCtx.waitUntil(promise) }
  );
  if (!result.ok) return failureResponse(result);
  if (result.caller.kind !== 'service' || result.caller.workload !== 'web') {
    return c.json({ error: 'insufficient_scope' }, 403);
  }
  observeInternalAuth('kiloclaw', match.grant.route, 'sts', 'web');
  return next();
}

export function webReadResourceMetadata(c: Context<AppEnv>): Response | Promise<Response> {
  const mode = c.env.KILOCLAW_WEB_READ_RECEIVER_AUTH;
  if (c.env.WORKER_ENV !== 'production' || (mode !== 'dual' && mode !== 'sts')) return c.notFound();
  return c.json({
    resource: `${RESOURCE_ORIGIN}${RESOURCE_PATH}`,
    authorization_servers: [issuer],
    scopes_supported: [
      STS_KILOCLAW_INSTANCE_STATUS_READ.scope,
      STS_KILOCLAW_OPENCLAW_EXPORT_READ.scope,
    ],
    bearer_methods_supported: ['header'],
  });
}
