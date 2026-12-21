import 'server-only';

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import { canAccessOrganizationSession } from '@kilocode/app-shared/organizations';
import {
  github_app_installations,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  decryptWithSymmetricKey,
  encryptWithSymmetricKey,
  timingSafeEqual,
} from '@kilocode/encryption';
import { db, primaryDatabaseHost } from '@kilocode/web-shared/lib/drizzle';
import { isLoopbackHostname } from '@kilocode/web-shared/lib/loopback-host';
import {
  admitsSsoPolicy,
  browserSsoProof,
  resolveEffectiveOrganizationSsoPolicies,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isSpeculativeRequest,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { hasScopedBrowserAuthorityCookie } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { hasBrowserBinding } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { activeCanonicalGitHubInstallation } from '@/lib/integrations/db/predicates';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { deploymentId } from './factory-workflows/approval-state';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  factoryDevOrigin,
  factoryDevPort,
  factorySubject,
} from '@kilocode/worker-utils/factory-dev-inventory';

const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
const nonce = z.string().regex(/^[\w-]{43}$/);
const audience = { environment: z.literal('development'), redirectUri: z.string() };
const authorization = z.strictObject({
  environment: audience.environment,
  redirect_uri: z.string(),
  state: nonce,
  code_challenge: nonce,
  code_challenge_method: z.literal('S256'),
});
const handoff = z.strictObject({ ...audience, code: nonce, state: nonce, verifier: nonce });
const accessRequest = z.strictObject({ ...audience, kiloUserId: factorySubject, loginId: nonce });
const proof = z.strictObject({
  cookie: z.string(),
  userId: z.string(),
  sessionId: z.string(),
  expiresAt: z.int(),
});

function error(status: number) {
  return new Response(null, { status, headers });
}

function redirect(url: URL) {
  return new Response(null, { status: 302, headers: { ...headers, Location: url.href } });
}

function setup(request: Request, internal: boolean) {
  if (process.env.NODE_ENV !== 'development' || process.env.VERCEL !== undefined) return null;
  const secret = process.env.FACTORY_IDENTITY_DEV_SECRET;
  const deployment = deploymentId.safeParse(process.env.FACTORY_WORKFLOW_DEV_DEPLOYMENT).data;
  const port = process.env.FACTORY_CLOUD_PORT ?? '8788';
  const ids = z
    .array(z.uuid())
    .min(1)
    .max(500)
    .safeParse(process.env.FACTORY_IDENTITY_DEV_ORGANIZATION_IDS?.split(','));
  if (
    !deployment ||
    !secret ||
    !nonce.safeParse(secret).success ||
    Buffer.from(secret, 'base64url').toString('base64url') !== secret ||
    secret === process.env.FACTORY_WORKFLOW_DEV_HANDOFF_SECRET ||
    !ids.success ||
    !factoryDevPort.safeParse(port).success ||
    port === '8787'
  )
    return null;
  const browser = browserSessionSetup();
  const redis = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  if (
    browser?.environment !== 'development' ||
    process.env.NEXT_DEV_HOSTNAME !== '127.0.0.1' ||
    process.env.KILO_DEV_ORIGIN !== browser.appOrigin ||
    !redis ||
    ![browser.appOrigin, browser.issuer, redis, process.env.FACTORY_GITHUB_DEV_ORIGIN].every(
      value => factoryDevOrigin.safeParse(value).success
    ) ||
    !isLoopbackHostname(primaryDatabaseHost()) ||
    !isAppOriginRequest(browser, request, new URL(request.url))
  )
    return null;
  const redirectUri = `http://localhost:${port}/auth/callback`;
  if (new URL(redirectUri).origin === browser.appOrigin) return null;
  if (
    internal &&
    (['cookie', 'origin'].some(name => request.headers.has(name)) ||
      [...request.headers.keys()].some(key => key.startsWith('sec-fetch-')) ||
      !timingSafeEqual(`Bearer ${secret}`, request.headers.get('authorization') ?? ''))
  )
    return null;
  return {
    secret,
    deployment,
    redirectUri,
    origin: browser.appOrigin,
    issuer: browser.issuer,
    ids: ids.data,
  };
}

type Setup = NonNullable<ReturnType<typeof setup>>;

function route(internal: boolean, handle: (request: Request, config: Setup) => Promise<Response>) {
  return async (request: Request) => {
    try {
      const config = setup(request, internal);
      if (!config) return error(404);
      if (
        request.method === 'POST' &&
        request.headers.get('content-type')?.split(';')[0] !== 'application/json'
      )
        return error(415);
      return await handle(request, config);
    } catch (cause) {
      return error(cause instanceof BoundedJsonTooLargeError ? 413 : 503);
    }
  };
}

async function checkIssuerMetadata(issuer: string) {
  const signal = AbortSignal.timeout(3500);
  const metadata = await fetch(`${issuer}/.well-known/oauth-authorization-server`, {
    redirect: 'error',
    signal,
    cache: 'no-store',
  });
  if (!metadata.body) return false;
  if (!metadata.ok) {
    await metadata.body.cancel().catch(() => undefined);
    return false;
  }
  const read = await readBoundedBody(metadata.body, 16_384, { signal });
  return (
    read.ok &&
    z
      .object({ issuer: z.literal(issuer) })
      .safeParse(JSON.parse(new TextDecoder().decode(read.bytes))).success
  );
}

export const ready = route(true, async (_request, config) => {
  const redis = await getRedisClient();
  const [issuerReady] = await Promise.all([
    checkIssuerMetadata(config.issuer),
    redis.ping(),
    db.execute(sql`select 1`),
  ]);
  if (!issuerReady) return error(503);
  return Response.json(
    { contract: 'factory-identity-v1', environment: 'development' },
    { headers }
  );
});

// Only the caller's random proof plus this registration can address and decrypt a record.
function record(config: Setup, ...binding: string[]) {
  const key = createHmac('sha256', config.secret)
    .update(
      JSON.stringify([
        'factory-identity-v1',
        'development',
        config.deployment,
        config.origin,
        config.redirectUri,
        ...binding,
      ])
    )
    .digest('base64');
  return { key, index: `factory-identity:${createHash('sha256').update(key).digest('hex')}` };
}

async function store(target: ReturnType<typeof record>, value: z.infer<typeof proof>) {
  const redis = await getRedisClient();
  const encrypted = encryptWithSymmetricKey(JSON.stringify(value), target.key);
  if ((await redis.set(target.index, encrypted, { nx: true, pxat: value.expiresAt })) !== 'OK') {
    throw new Error('Factory login unavailable');
  }
}

async function session(cookie: string) {
  const auth = await getUserFromSessionForCredentialIssuance({
    requestHeaders: new Headers({ cookie }),
    includeVerifiedExpiry: true,
  });
  if (auth.sessionCheckUnavailable) throw new Error('Session check unavailable');
  if (
    !auth.user ||
    auth.browserSessionFamily !== 'uts' ||
    !auth.webSessionId ||
    !auth.verifiedExpiresAt
  )
    return null;
  const expiry = Date.parse(auth.verifiedExpiresAt);
  if (!(expiry > Date.now())) return null;
  return {
    user: auth.user,
    sessionId: auth.webSessionId,
    expiry,
    sso: browserSsoProof({
      kiloSourceOrganizationId: auth.ssoSourceOrganizationId,
      workosOrganizationId: auth.browserSessionSsoOrganization,
    }),
  };
}

async function current(target: ReturnType<typeof record>, consume: boolean) {
  const redis = await getRedisClient();
  const encrypted = consume
    ? await redis.getdel<string>(target.index)
    : await redis.get<string>(target.index);
  if (!encrypted) return null;
  const saved = proof.parse(JSON.parse(decryptWithSymmetricKey(encrypted, target.key)));
  if (saved.expiresAt <= Date.now()) return null;
  const live = await session(saved.cookie);
  if (
    !live ||
    live.user.id !== saved.userId ||
    live.sessionId !== saved.sessionId ||
    saved.expiresAt <= Date.now()
  )
    return null;
  return { ...live, saved };
}

export const authorize = route(false, async (request, config) => {
  if (isSpeculativeRequest(request) || request.headers.has('authorization')) return error(400);
  const url = new URL(request.url);
  const params = url.searchParams;
  const resume = params.size === 1 ? nonce.safeParse(params.get('resume')).data : undefined;
  const target = resume ? record(config, 'resume', resume) : null;
  const redis = target ? await getRedisClient() : null;
  const value = target && redis ? await redis.get<string>(target.index) : null;
  const input = target
    ? value && authorization.parse(JSON.parse(decryptWithSymmetricKey(value, target.key)))
    : params.size === 5 && authorization.safeParse(Object.fromEntries(params)).data;
  if (!input || input.redirect_uri !== config.redirectUri) return error(400);
  const cookie = (request.headers.get('cookie') ?? '')
    .split(';')
    .filter(pair => hasBrowserBinding(pair) || hasScopedBrowserAuthorityCookie(pair))
    .join(';');
  const live = cookie ? await session(cookie) : null;
  if (!live) {
    if (resume) return error(401);
    const id = randomBytes(32).toString('base64url');
    const target = record(config, 'resume', id);
    const redis = await getRedisClient();
    if (
      (await redis.set(target.index, encryptWithSymmetricKey(JSON.stringify(input), target.key), {
        nx: true,
        ex: 600,
      })) !== 'OK'
    )
      return error(503);
    const signIn = new URL('/users/sign_in', config.origin);
    signIn.searchParams.set('uts', '1');
    signIn.searchParams.set('callbackPath', `/factory-auth?resume=${id}`);
    return redirect(signIn);
  }
  if (!factorySubject.safeParse(live.user.id).success) return error(403);
  if (target && redis && (await redis.getdel<string>(target.index)) !== value) return error(400);
  const code = randomBytes(32).toString('base64url');
  await store(record(config, 'code', code, input.state, input.code_challenge), {
    cookie,
    userId: live.user.id,
    sessionId: live.sessionId,
    expiresAt: Math.min(live.expiry, Date.now() + 60_000),
  });
  const callback = new URL(config.redirectUri);
  callback.search = new URLSearchParams({ code, state: input.state }).toString();
  // UTS email forms restrict form-action through every redirect in the original navigation.
  if (request.headers.get('sec-fetch-mode') === 'navigate') {
    return browserSessionResponse({
      status: 200,
      handoff: {
        title: 'Continue to Factory',
        message: 'Signed in. Continue to Factory.',
        destination: callback.href,
        appOrigin: config.origin,
      },
    });
  }
  return redirect(callback);
});

export const exchange = route(true, async (request, config) => {
  const input = handoff.safeParse(await readBoundedJson(request, 4096)).data;
  if (!input || input.redirectUri !== config.redirectUri) return error(400);
  const { code, state, verifier, environment, redirectUri } = input;
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const live = await current(record(config, 'code', code, state, challenge), true);
  if (!live) return error(400);
  const loginId = `L${randomBytes(32).toString('base64url').slice(1)}`;
  const kiloUserId = live.user.id;
  const expiresAt = Math.min(live.expiry, Date.now() + 8 * 3_600_000);
  await store(record(config, 'login', loginId, kiloUserId), { ...live.saved, expiresAt });
  const name = live.user.google_user_name.trim();
  const displayName = name && !name.includes('@') ? name.slice(0, 120) : 'Kilo user';
  return Response.json(
    { kiloUserId, displayName, loginId, expiresAt, state, environment, redirectUri },
    { headers }
  );
});

export const access = route(true, async (request, config) => {
  const input = accessRequest.safeParse(await readBoundedJson(request, 4096)).data;
  if (!input || input.redirectUri !== config.redirectUri) return error(400);
  const { kiloUserId, loginId } = input;
  const live = await current(record(config, 'login', loginId, kiloUserId), false);
  if (!live) return Response.json({ status: 'revoked' }, { headers });
  const members = await db
    .select({ id: organizations.id, name: organizations.name, role: organization_memberships.role })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organization_memberships.organization_id, organizations.id))
    .where(
      and(
        eq(organization_memberships.kilo_user_id, live.user.id),
        inArray(organizations.id, config.ids),
        isNull(organizations.deleted_at)
      )
    );
  const ids = members.map(member => member.id);
  const policies = await resolveEffectiveOrganizationSsoPolicies(ids);
  const connections = await db
    .select({ org: platform_integrations.owned_by_organization_id, id: platform_integrations.id })
    .from(platform_integrations)
    .innerJoin(
      github_app_installations,
      eq(platform_integrations.github_installation_id, github_app_installations.id)
    )
    .where(
      and(
        inArray(platform_integrations.owned_by_organization_id, ids),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        isNull(platform_integrations.owned_by_user_id),
        eq(github_app_installations.account_type, 'Organization'),
        organizationWorkflowGitHubConnectionSql(),
        activeCanonicalGitHubInstallation(),
        inArray(github_app_installations.repository_access, ['all', 'selected'])
      )
    );
  const results = members.map(({ id, name, role }) => {
    const policy = policies.get(id);
    const ssoMet = !!policy && admitsSsoPolicy(policy, live.sso);
    const eligible = canAccessOrganizationSession(role);
    const matches = connections.filter(connection => connection.org === id);
    const integrationId = eligible && ssoMet && matches.length === 1 ? matches[0]?.id : null;
    return { id, name: name.trim().slice(0, 120), eligible, ssoMet, integrationId };
  });
  return Response.json({ status: 'active', kiloUserId, organizations: results }, { headers });
});
