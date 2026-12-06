import { trpcServer } from '@hono/trpc-server';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD } from '@kilocode/sts-contracts';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_TOKEN_EXCHANGE_ACTOR,
} from '@kilocode/uts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { createUtsFixture, type FixtureClaims } from '@kilocode/worker-uts-auth/testing';
import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { HonoContext } from '../../src/hono-context.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
} from '../../src/internal-service-auth.test-fixture.js';
import { authMiddleware } from '../../src/middleware/auth.js';
import { balanceMiddleware } from '../../src/middleware/balance.js';
import { router } from '../../src/router/auth.js';
import { createSessionQuestionHandlers } from '../../src/router/handlers/session-questions.js';
import type { Env } from '../../src/types.js';

const connectionString = process.env.POSTGRES_URL;
if (!connectionString || !['localhost', '127.0.0.1'].includes(new URL(connectionString).hostname)) {
  throw new Error('The pending-interactions proof requires local Postgres');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const owner = `pending-owner-${crypto.randomUUID()}`;
const org = crypto.randomUUID();
const foreignOrg = crypto.randomUUID();
const cloud = `workspace_${crypto.randomUUID()}`;
const kilo = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
const worktree = `worktree_${crypto.randomUUID()}`;
const grantId = crypto.randomUUID();
const input = {
  organizationId: org,
  cloudAgentSessionId: cloud,
  expectedKiloSessionId: kilo,
  expectedWorktreeId: worktree,
};
const pending = {
  questions: [{ id: 'question_fixture' }],
  permissions: [{ id: 'permission_fixture' }],
};
const fixture = await createUtsFixture();
const signer = await testSigner();
const serviceScope = STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD.scope;
const webProof = await serviceToken(signer, { scope: serviceScope });
const pendingRead = vi.fn(async () => pending);
const namespace = {
  idFromName: vi.fn((id: string) => id),
  get: vi.fn(() => ({ getPendingInteractions: pendingRead })),
};
const env = {
  HYPERDRIVE: { connectionString },
  USER_BEARER_ACCEPT: 'legacy-and-uts',
  UTS_PENDING_INTERACTIONS_READ_ACCEPT: 'true',
  UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT: 'true',
  ENVIRONMENT: 'development',
  STS_ENVIRONMENT: 'production',
  UTS_FEED: fixture.feed,
  SANDBOX_SESSION: namespace,
} as unknown as Env;

const app = new Hono<HonoContext>();
app.use('/trpc/*', authMiddleware, balanceMiddleware);
app.use(
  '/trpc/*',
  trpcServer({
    endpoint: '/trpc',
    router: router({
      getPendingInteractions: createSessionQuestionHandlers().getPendingInteractions,
    }),
    createContext: (_opts, c) => {
      expect(c.get('authToken')).toBeUndefined();
      return {
        env: c.env,
        userId: c.get('userId'),
        utsSessionReaderUserId: c.get('utsSessionReaderUserId'),
        utsSessionReaderOrganizationId: c.get('utsSessionReaderOrganizationId'),
        utsOrgPendingInteractionsOrganizationId: c.get('utsOrgPendingInteractionsOrganizationId'),
        request: c.req.raw,
      };
    },
  })
);

beforeAll(async () => {
  stubKeySet(signer);
  await client.db.insert(kilocode_users).values({
    id: owner,
    google_user_email: `${owner}@example.test`,
    google_user_name: 'Pending interactions fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
  await client.db.insert(organizations).values([
    { id: org, name: 'Pending interactions fixture' },
    { id: foreignOrg, name: 'Foreign organization fixture' },
  ]);
  await client.db
    .insert(organization_memberships)
    .values({ organization_id: org, kilo_user_id: owner, role: 'member' });
  await client.db
    .insert(cloud_agent_worktrees)
    .values({ worktree_id: worktree, kilo_user_id: owner, organization_id: org });
  await client.db.insert(cli_sessions_v2).values({
    session_id: kilo,
    cloud_agent_session_id: cloud,
    cloud_agent_worktree_id: worktree,
    kilo_user_id: owner,
    organization_id: org,
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  try {
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, kilo));
    await client.db
      .delete(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, worktree));
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, owner));
    await client.db.delete(organizations).where(inArray(organizations.id, [org, foreignOrg]));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, owner));
  } finally {
    await client.pool.end();
  }
});

beforeEach(() => vi.clearAllMocks());

const mobile = { scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, client_id: 'kilo-mobile' };
const mcp = {
  scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  client_id: 'https://agent.example.test/oauth/client.json',
  act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
  req: UTS_TOKEN_EXCHANGE_ACTOR,
};

async function read(
  options: {
    claims?: Partial<FixtureClaims>;
    target?: Partial<typeof input>;
    transport?: string | null;
    headerOrg?: string;
    bindings?: Env;
    batch?: boolean;
    method?: 'GET' | 'POST';
  } = {}
) {
  const now = Math.floor(Date.now() / 1000);
  const bearer = await fixture.mint({
    aud: 'kilo-api',
    sub: owner,
    org,
    sid: grantId,
    iat: now,
    exp: now + 240,
    ...mobile,
    ...options.claims,
  });
  const params = new URLSearchParams({ input: JSON.stringify({ ...input, ...options.target }) });
  if (options.batch) params.set('batch', '1');
  const headers = new Headers({
    authorization: `Bearer ${bearer}`,
    'x-kilocode-organizationid': options.headerOrg ?? org,
  });
  if (options.transport !== null)
    headers.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, options.transport ?? webProof);
  return await app.request(
    `/trpc/getPendingInteractions?${params.toString()}`,
    {
      method: options.method ?? 'GET',
      headers,
    },
    options.bindings ?? env
  );
}

it.each([mobile, mcp])('serves the exact signed $scope claim and Web workload', async claims => {
  const response = await read({ claims });
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ result: { data: pending } });
  expect(namespace.idFromName).toHaveBeenCalledExactlyOnceWith(`${owner}:${cloud}`);
});

it.each([
  ['missing STS proof', { transport: null }, 401],
  ['wrong STS procedure', { transport: await serviceToken(signer) }, 403],
  [
    'wrong STS workload',
    { transport: await serviceToken(signer, { scope: serviceScope, workload: 'kilo-mcp' }) },
    403,
  ],
  ['wrong subject', { claims: { sub: 'unknown-user' } }, 401],
  ['wrong mobile client', { claims: { client_id: 'kilo-cli' } }, 403],
  ['wrong MCP actor', { claims: { ...mcp, act: { sub: 'web' } } }, 403],
  ['MCP missing actor', { claims: { ...mcp, act: undefined } }, 403],
  ['MCP first-party client', { claims: { ...mcp, client_id: 'kilo-cli' } }, 403],
  ['wrong signed tenant', { claims: { org: foreignOrg } }, 403],
  ['wrong input tenant', { target: { organizationId: foreignOrg } }, 403],
  ['wrong Kilo session', { target: { expectedKiloSessionId: `ses_${'f'.repeat(26)}` } }, 403],
  ['wrong worktree', { target: { expectedWorktreeId: `worktree_${crypto.randomUUID()}` } }, 403],
  ['batch', { batch: true }, 400],
  ['POST', { method: 'POST' }, 400],
  [
    'selector off',
    { bindings: { ...env, UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT: undefined } },
    403,
  ],
] as const)('refuses %s without reaching the DO', async (_name, options, status) => {
  expect((await read(options)).status).toBe(status);
  expect(namespace.get).not.toHaveBeenCalled();
});

it('names the RFC 9728 discovery document when the Web proof is absent', async () => {
  const response = await read({ transport: null });
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toMatch(/^Bearer resource_metadata=".+"/);
  expect(namespace.get).not.toHaveBeenCalled();
});

it('rechecks current direct membership before reading an unchanged grant', async () => {
  await client.db
    .delete(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, owner));
  try {
    expect((await read()).status).toBe(403);
    expect(namespace.get).not.toHaveBeenCalled();
  } finally {
    await client.db
      .insert(organization_memberships)
      .values({ organization_id: org, kilo_user_id: owner, role: 'member' });
  }
});

it('does not widen the personal pending-interactions grant to an organization', async () => {
  const response = await read({
    transport: null,
    claims: {
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:pending-interactions.read',
      client_id: 'kilo-web',
      org: undefined,
    },
  });
  expect(response.status).toBe(403);
  expect(namespace.get).not.toHaveBeenCalled();
});
