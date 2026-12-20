import { expect, test } from '@jest/globals';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import {
  auto_routing_custom_routers,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_AUTO_ROUTING_WRITE_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import {
  getGatewayUserFromAuth,
  resolveGatewayBearer,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  createKiloApiUserVerifier,
  type KiloApiUserVerifierState,
} from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import {
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import { and, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { GET as getPlatformMeasurements } from '../platform-measurements/route';
import { GET as getMode } from '../mode/route';
import { GET as listRouters, POST as createRouter } from './route';
import {
  DELETE as deleteRouter,
  GET as getRouter,
  PATCH as updateRouter,
} from './[scope]/[slug]/route';
import {
  DELETE as removeEntry,
  POST as registerEntry,
} from './[scope]/[slug]/client-entries/route';

let mockHeaders = new Headers();
const mockVerifierState = jest.fn<KiloApiUserVerifierState, []>();

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client'
  ),
  getCustomRouterStatus: jest.fn(async () => ({ status: 503, body: {} })),
  getCustomRouterStatusesBatch: jest.fn(async () => ({ status: 503, body: {} })),
  getPlatformMeasurements: jest.fn(async () => ({
    status: 200,
    body: { baseRouter: 'efficient', models: [] },
  })),
}));
jest.mock('next/headers', () => ({ headers: async () => mockHeaders }));
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

function request(
  method: string,
  route: string,
  token: string,
  search = '',
  org?: string,
  body?: unknown
) {
  mockHeaders = new Headers({ authorization: `Bearer ${token}` });
  if (org !== undefined) mockHeaders.set('x-kilocode-organizationid', org);
  if (body !== undefined) mockHeaders.set('content-type', 'application/json');
  return new NextRequest(`http://localhost/api/auto-routing/${route}${search}`, {
    headers: mockHeaders,
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('admits the signed org-bound benchmark bearer on the router list, not sibling reads or writes', async () => {
  const fixture = await createUtsFixture([KILO_API_AUTO_ROUTING_READ_SCOPE]);
  const transport = fixture.transport({ available: true, list: emptyRevocationList() });
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(transport),
    issuer: transport.issuer,
    resource: transport.resource,
    prewarmFeedToken: transport.prewarmFeedToken,
  });
  await insertTestUser({ id: DEFAULT_BENCHMARK_USER_ID, is_bot: true });
  await db.insert(organizations).values({ id: DEFAULT_BENCHMARK_ORG_ID, name: 'Routing fixture' });
  await db.insert(organization_memberships).values({
    organization_id: DEFAULT_BENCHMARK_ORG_ID,
    kilo_user_id: DEFAULT_BENCHMARK_USER_ID,
    role: 'owner',
  });
  const claims = {
    sub: DEFAULT_BENCHMARK_USER_ID,
    org: DEFAULT_BENCHMARK_ORG_ID,
    client_id: 'auto-routing-benchmark',
    req: 'auto-routing-benchmark',
    bot_user: true,
    scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
  };
  const token = await fixture.token(claims);
  const routers = 'custom-routers';
  const search = `?organizationId=${DEFAULT_BENCHMARK_ORG_ID}`;
  const list = await listRouters(request('GET', routers, token, search, DEFAULT_BENCHMARK_ORG_ID));
  expect(list.status).toBe(200);
  await expect(list.json()).resolves.toEqual({ routers: [], canCreate: true });
  // The organization header is a supported selector for the same signed organization.
  const headerOnly = await listRouters(
    request('GET', routers, token, '', DEFAULT_BENCHMARK_ORG_ID)
  );
  expect(headerOnly.status).toBe(200);
  await expect(headerOnly.json()).resolves.toEqual({ routers: [], canCreate: true });
  expect(
    (await listRouters(request('GET', routers, token, search, crypto.randomUUID()))).status
  ).toBe(403);
  expect((await getMode(request('GET', 'mode', token, search))).status).toBe(403);

  for (const wrong of [
    { org: crypto.randomUUID() },
    { req: 'another-workload' },
    { sub: 'bot-internal-other' },
    { aud: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_INFERENCE_SCOPE },
    { aud: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE },
  ]) {
    const wrongToken = await fixture.token({ ...claims, ...wrong });
    expect((await listRouters(request('GET', routers, wrongToken, search))).status).toBe(403);
  }

  const item = `${routers}/org/fixture`;
  const entries = `${item}/client-entries`;
  const context = { params: Promise.resolve({ scope: 'org', slug: 'fixture' }) };
  expect((await createRouter(request('POST', routers, token, search))).status).toBe(403);
  expect((await updateRouter(request('PATCH', item, token, search), context)).status).toBe(403);
  expect((await deleteRouter(request('DELETE', item, token, search), context)).status).toBe(403);
  expect((await registerEntry(request('POST', entries, token, search), context)).status).toBe(403);
  expect((await removeEntry(request('DELETE', entries, token, search), context)).status).toBe(403);
  expect(await db.select().from(auto_routing_custom_routers)).toEqual([]);
});

test('admits a human kilo-cli UTS token on the router reads and writes', async () => {
  const fixture = await createUtsFixture([
    KILO_API_AUTO_ROUTING_READ_SCOPE,
    KILO_API_AUTO_ROUTING_WRITE_SCOPE,
  ]);
  const transport = fixture.transport({ available: true, list: emptyRevocationList() });
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(transport),
    issuer: transport.issuer,
    resource: transport.resource,
    prewarmFeedToken: transport.prewarmFeedToken,
  });
  const user = await insertTestUser();
  const readToken = await fixture.token({
    sub: user.id,
    scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
    client_id: 'kilo-cli',
  });
  const writeToken = await fixture.token({
    sub: user.id,
    scope: KILO_API_AUTO_ROUTING_WRITE_SCOPE,
    client_id: 'kilo-cli',
  });
  const routers = 'custom-routers';

  const list = await listRouters(request('GET', routers, readToken));
  expect(list.status).toBe(200);
  await expect(list.json()).resolves.toEqual({ routers: [], canCreate: true });

  const item = `${routers}/user/fixture`;
  const context = { params: Promise.resolve({ scope: 'user', slug: 'fixture' }) };
  expect((await getRouter(request('GET', item, readToken), context)).status).toBe(404);

  const measurements = await getPlatformMeasurements(
    request('GET', 'platform-measurements', readToken, '?router=efficient')
  );
  expect(measurements.status).toBe(200);

  // Every write route authenticates the human token; each answer is its own body or lookup
  // failure, never an authentication refusal.
  expect((await createRouter(request('POST', routers, writeToken))).status).toBe(400);
  expect((await updateRouter(request('PATCH', item, writeToken), context)).status).toBe(400);
  expect((await deleteRouter(request('DELETE', item, writeToken), context)).status).toBe(404);
  const entries = `${item}/client-entries`;
  expect((await registerEntry(request('POST', entries, writeToken), context)).status).toBe(400);
  // The delete handler validates its entry body before any router lookup.
  expect((await removeEntry(request('DELETE', entries, writeToken), context)).status).toBe(400);
});

test('binds a verified UTS token to its own tenant on the router list', async () => {
  const fixture = await createUtsFixture([KILO_API_AUTO_ROUTING_READ_SCOPE]);
  const transport = fixture.transport({ available: true, list: emptyRevocationList() });
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(transport),
    issuer: transport.issuer,
    resource: transport.resource,
    prewarmFeedToken: transport.prewarmFeedToken,
  });
  const user = await insertTestUser();
  const organizationId = crypto.randomUUID();
  await db.insert(organizations).values({ id: organizationId, name: 'Tenant fixture' });
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: user.id,
    role: 'owner',
  });
  await db.insert(auto_routing_custom_routers).values([
    {
      owned_by_user_id: user.id,
      legacy_pool: true,
      slug: 'personal',
      name: 'Personal fixture',
      base_router: 'efficient',
      mode: 'cost_per_accuracy',
      entries: [],
      default_entry_key: 'personal',
    },
    {
      owned_by_organization_id: organizationId,
      legacy_pool: true,
      slug: 'organization',
      name: 'Organization fixture',
      base_router: 'efficient',
      mode: 'cost_per_accuracy',
      entries: [],
      default_entry_key: 'organization',
    },
  ]);
  const personalToken = await fixture.token({
    sub: user.id,
    scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
    client_id: 'kilo-cli',
  });
  const organizationToken = await fixture.token({
    sub: user.id,
    org: organizationId,
    scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
    client_id: 'kilo-cli',
  });

  const personal = await listRouters(request('GET', 'custom-routers', personalToken));
  expect(personal.status).toBe(200);
  await expect(personal.json()).resolves.toMatchObject({
    routers: [expect.objectContaining({ slug: 'personal' })],
  });

  const organization = await listRouters(
    request('GET', 'custom-routers', organizationToken, `?organizationId=${organizationId}`)
  );
  expect(organization.status).toBe(200);
  await expect(organization.json()).resolves.toMatchObject({
    routers: [expect.objectContaining({ slug: 'organization' })],
  });
});

test('isolates a legacy organization-bound bearer token from personal routers', async () => {
  const user = await insertTestUser();
  const organizationId = crypto.randomUUID();
  const otherOrganizationId = crypto.randomUUID();
  await db.insert(organizations).values([
    { id: organizationId, name: 'Legacy bound tenant' },
    { id: otherOrganizationId, name: 'Legacy other tenant' },
  ]);
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: user.id,
    role: 'owner',
  });
  await db.insert(auto_routing_custom_routers).values([
    {
      owned_by_user_id: user.id,
      legacy_pool: true,
      slug: 'personal',
      name: 'Personal fixture',
      base_router: 'efficient',
      mode: 'cost_per_accuracy',
      entries: [],
      default_entry_key: 'personal',
    },
    {
      owned_by_organization_id: organizationId,
      legacy_pool: true,
      slug: 'organization',
      name: 'Organization fixture',
      base_router: 'efficient',
      mode: 'cost_per_accuracy',
      entries: [],
      default_entry_key: 'organization',
    },
  ]);
  const token = signTestApiToken(
    user,
    { organizationId, organizationRole: 'owner' },
    { expiresIn: 3600 }
  );
  const routers = 'custom-routers';

  const listed = await listRouters(request('GET', routers, token));
  expect(listed.status).toBe(200);
  await expect(listed.json()).resolves.toMatchObject({
    routers: [expect.objectContaining({ slug: 'organization' })],
    canCreate: true,
  });

  const mixedCase = await listRouters(
    request('GET', routers, token, `?organizationId=${organizationId.toUpperCase()}`)
  );
  expect(mixedCase.status).toBe(200);
  await expect(mixedCase.json()).resolves.toMatchObject({
    routers: [expect.objectContaining({ slug: 'organization' })],
  });
  expect(
    (await listRouters(request('GET', routers, token, `?organizationId=${otherOrganizationId}`)))
      .status
  ).toBe(403);
  expect(
    (await listRouters(request('GET', routers, token, '?organizationId=not-a-uuid'))).status
  ).toBe(400);

  const item = `${routers}/user/personal`;
  const context = { params: Promise.resolve({ scope: 'user', slug: 'personal' }) };
  expect((await getRouter(request('GET', item, token), context)).status).toBe(404);
  expect(
    (await updateRouter(request('PATCH', item, token, '', undefined, { name: 'Stolen' }), context))
      .status
  ).toBe(404);
  expect((await deleteRouter(request('DELETE', item, token), context)).status).toBe(404);
  const [personal] = await db
    .select()
    .from(auto_routing_custom_routers)
    .where(
      and(
        eq(auto_routing_custom_routers.slug, 'personal'),
        eq(auto_routing_custom_routers.owned_by_user_id, user.id)
      )
    );
  expect(personal?.name).toBe('Personal fixture');
});

test('keeps the unsplit multi-audience Web bot token working on chat and the router list', async () => {
  const organizationId = crypto.randomUUID();
  const user = await insertTestUser({
    id: 'bot-internal-legacy-fixture',
    is_bot: true,
    api_token_pepper: crypto.randomUUID(),
  });
  await db.insert(organizations).values({ id: organizationId, name: 'Legacy fixture' });
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: user.id,
    role: 'member',
  });
  const issuedAt = Math.floor(Date.now() / 1000);
  const token = jwt.sign(
    buildModernKiloTokenPayload({
      userId: user.id,
      pepper: user.api_token_pepper,
      env: process.env.NODE_ENV,
      audience: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
      issuedAt,
      expiresAt: issuedAt + 3600,
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      extra: { tokenSource: 'internal-bot', organizationId, organizationRole: 'member' },
    }),
    await readNextAuthSecret(),
    { algorithm: 'HS256' }
  );
  const listRequest = request('GET', 'custom-routers', token, '', organizationId);
  expect((await listRouters(listRequest)).status).toBe(200);
  const bearer = await resolveGatewayBearer(listRequest.headers, 'ci-chat');
  await expect(getGatewayUserFromAuth(listRequest.headers, bearer)).resolves.toMatchObject({
    user: { id: user.id },
    organizationId,
  });
});
