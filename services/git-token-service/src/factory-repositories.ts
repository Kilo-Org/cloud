import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/db/schema-types';
import { getWorkerDb } from '@kilocode/db/client';
import {
  github_app_installations as installations,
  kilocode_users,
  organization_memberships as memberships,
  organizations,
  platform_integrations as integrations,
} from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  factoryDevPort as port,
  factoryDevOrigin as localOrigin,
  factorySubject,
  liveFactoryRepositories,
} from '@kilocode/worker-utils/factory-dev-inventory';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { availableAccountCondition } from './account-availability.js';
import { readBoundedJsonBody } from './lib/bounded-read.js';

const noStore = { 'Cache-Control': 'no-store' };
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const localConfig = z.object({
  WORKER_ENV: z.literal('development'),
  STS_ENVIRONMENT: z.literal('development'),
  STS_RESOURCE_ORIGIN: localOrigin,
  FACTORY_IDENTITY_DEV_SECRET: proof.refine(
    value => Buffer.from(value, 'base64url').toString('base64url') === value
  ),
  FACTORY_CLOUD_PORT: port.refine(value => value !== '8787').default('8788'),
  KILO_DEV_ORIGIN: localOrigin,
  FACTORY_GITHUB_DEV_ORIGIN: localOrigin,
  HYPERDRIVE: z.object({
    connectionString: z.url({
      protocol: /^postgres(ql)?$/,
      hostname: /^(localhost|127\.0\.0\.1|\[::1\]|[a-f0-9]{32}\.hyperdrive\.local)$/,
    }),
  }),
});
const scopeSchema = z.strictObject({
  kiloUserId: factorySubject,
  organizationId: z.uuid(),
  integrationId: z.uuid(),
});
const accessSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('revoked') }),
  z.object({
    status: z.literal('active'),
    kiloUserId: z.string(),
    organizations: z
      .array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          eligible: z.boolean(),
          ssoMet: z.boolean(),
          integrationId: z.uuid().nullable(),
        })
      )
      .max(500),
  }),
]);

function failure(status: number) {
  return new Response(null, { status, headers: noStore });
}

async function fetchFactoryJson(url: string, init: RequestInit, maxBytes: number) {
  const response = await fetch(url, init);
  if (response.status !== 200 || !response.body || init.signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('Factory upstream unavailable');
  }
  return readBoundedJsonBody(response.body, maxBytes);
}

async function currentInstallation(connection: string, scope: z.infer<typeof scopeSchema>) {
  const db = getWorkerDb(connection, { connectionTimeoutMillis: 2000, statement_timeout: 2000 });
  const [installation] = await db
    .select({
      id: installations.installation_id,
      login: installations.account_login,
      access: installations.repository_access,
      repositories: installations.repositories,
    })
    .from(integrations)
    .innerJoin(installations, eq(integrations.github_installation_id, installations.id))
    .innerJoin(organizations, eq(integrations.owned_by_organization_id, organizations.id))
    .innerJoin(memberships, eq(memberships.organization_id, organizations.id))
    .innerJoin(kilocode_users, eq(kilocode_users.id, memberships.kilo_user_id))
    .where(
      and(
        eq(memberships.kilo_user_id, scope.kiloUserId),
        inArray(memberships.role, ORGANIZATION_SESSION_ACCESS_ROLES),
        availableAccountCondition(),
        isNull(organizations.deleted_at),
        eq(integrations.owned_by_organization_id, scope.organizationId),
        isNull(integrations.owned_by_user_id),
        eq(integrations.id, scope.integrationId),
        organizationWorkflowGitHubConnectionSql(),
        eq(integrations.integration_type, 'app'),
        eq(integrations.integration_status, 'active'),
        isNull(integrations.suspended_at),
        isNull(integrations.auth_invalid_at),
        isNull(integrations.github_disconnected_at),
        eq(installations.installation_id, integrations.platform_installation_id),
        eq(
          installations.github_app_type,
          sql`COALESCE(${integrations.github_app_type}, 'standard')`
        ),
        eq(installations.account_type, 'Organization'),
        eq(installations.lifecycle_state, 'active'),
        isNull(installations.suspended_at),
        isNull(installations.auth_invalid_at),
        isNull(installations.deleted_at),
        inArray(installations.repository_access, ['all', 'selected'])
      )
    )
    .limit(1);
  return installation;
}

export async function factoryRepositories(request: Request, url: URL, env: CloudflareEnv) {
  const config = localConfig.safeParse(env);
  const host = request.headers.get('host');
  const peer = request.headers.get('cf-connecting-ip');
  if (
    !config.success ||
    !localOrigin.safeParse(url.origin).success ||
    url.port !== new URL(config.data.STS_RESOURCE_ORIGIN).port ||
    (host !== null &&
      (!localOrigin.safeParse(`http://${host}`).success || !host.endsWith(`:${url.port}`))) ||
    (peer !== null && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) ||
    url.search
  ) {
    return failure(404);
  }
  if (
    request.headers.has('origin') ||
    request.headers.has('cookie') ||
    [...request.headers.keys()].some(key => key.toLowerCase().startsWith('sec-fetch-'))
  ) {
    return failure(403);
  }
  const authorization = `Bearer ${config.data.FACTORY_IDENTITY_DEV_SECRET}`;
  if (!timingSafeEqual(request.headers.get('authorization') ?? '', authorization)) {
    return failure(401);
  }
  if (url.pathname === '/factory/repositories/ready') {
    if (request.method !== 'GET') return failure(405);
    const probe = new AbortController();
    try {
      const db = getWorkerDb(config.data.HYPERDRIVE.connectionString, {
        connectionTimeoutMillis: 2000,
        statement_timeout: 2000,
      });
      const [mock] = await Promise.all([
        fetchFactoryJson(
          `${config.data.FACTORY_GITHUB_DEV_ORIGIN}/app/installations/ready`,
          {
            redirect: 'manual',
            signal: AbortSignal.any([probe.signal, AbortSignal.timeout(3500)]),
          },
          1024
        ),
        db.execute(sql`select 1`),
      ]);
      if (!z.object({ contract: z.literal('factory-mock-github-v1') }).safeParse(mock).success)
        return failure(503);
    } catch {
      probe.abort();
      return failure(503);
    }
    return Response.json(
      { contract: 'factory-repositories-v1', environment: 'development' },
      { headers: noStore }
    );
  }
  if (request.method !== 'POST') return failure(405);
  const login = proof.safeParse(request.headers.get('x-factory-login-id'));
  if (!login.success) return failure(401);
  if (
    !request.body ||
    !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')
  ) {
    return failure(400);
  }
  const input = scopeSchema.safeParse(
    await readBoundedJsonBody(request.body, 4096).catch(() => null)
  );
  if (!input.success) return failure(400);
  const { kiloUserId, organizationId, integrationId } = input.data;
  const { KILO_DEV_ORIGIN, FACTORY_CLOUD_PORT, FACTORY_GITHUB_DEV_ORIGIN, HYPERDRIVE } =
    config.data;
  try {
    const access = accessSchema.parse(
      await fetchFactoryJson(
        `${KILO_DEV_ORIGIN}/api/factory-auth/access`,
        {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({
            kiloUserId,
            loginId: login.data,
            redirectUri: `http://localhost:${FACTORY_CLOUD_PORT}/auth/callback`,
            environment: 'development',
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(3500),
        },
        256 * 1024
      )
    );
    if (access.status !== 'active' || access.kiloUserId !== kiloUserId) return failure(403);
    const matches = access.organizations.filter(org => org.id === organizationId);
    const [org] = matches;
    if (
      matches.length !== 1 ||
      !org.eligible ||
      !org.ssoMet ||
      org.integrationId !== integrationId
    ) {
      return failure(403);
    }

    const installation = await currentInstallation(HYPERDRIVE.connectionString, input.data);
    if (!installation) return failure(403);
    const live = await liveFactoryRepositories(FACTORY_GITHUB_DEV_ORIGIN, installation);
    if (!live) return failure(403);
    const repositories = live.map(repo => repo.full_name);
    return Response.json({ ...input.data, repositories }, { headers: noStore });
  } catch {
    return failure(503);
  }
}
