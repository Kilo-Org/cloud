import { afterEach, expect, test } from '@jest/globals';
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
import {
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { GET as getMode } from '../mode/route';
import { GET as listRouters, POST as createRouter } from './route';
import { DELETE as deleteRouter, PATCH as updateRouter } from './[scope]/[slug]/route';
import {
  DELETE as removeEntry,
  POST as registerEntry,
} from './[scope]/[slug]/client-entries/route';

let mockHeaders = new Headers();
const mockVerifierState = jest.fn<KiloApiUserVerifierState, []>();
const originalMode = process.env.KILO_API_BEARER_ACCEPT;
const originalGatewayMode = process.env.KILO_GATEWAY_BEARER_ACCEPT;

jest.mock('next/headers', () => ({ headers: async () => mockHeaders }));
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

afterEach(() => {
  if (originalMode === undefined) delete process.env.KILO_API_BEARER_ACCEPT;
  else process.env.KILO_API_BEARER_ACCEPT = originalMode;
  if (originalGatewayMode === undefined) delete process.env.KILO_GATEWAY_BEARER_ACCEPT;
  else process.env.KILO_GATEWAY_BEARER_ACCEPT = originalGatewayMode;
});

function request(method: string, route: string, token: string, search = '', org?: string) {
  mockHeaders = new Headers({ authorization: `Bearer ${token}` });
  if (org !== undefined) mockHeaders.set('x-kilocode-organizationid', org);
  return new NextRequest(`http://localhost/api/auto-routing/${route}${search}`, {
    headers: mockHeaders,
    method,
  });
}

test('admits the signed org-bound benchmark bearer on the router list, not sibling reads or writes', async () => {
  process.env.KILO_API_BEARER_ACCEPT = 'legacy-and-uts-additive';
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
  expect(
    (await listRouters(request('GET', routers, token, '', DEFAULT_BENCHMARK_ORG_ID))).status
  ).toBe(403);
  expect(
    (await listRouters(request('GET', routers, token, search, crypto.randomUUID()))).status
  ).toBe(403);
  expect((await getMode(request('GET', 'mode', token, search))).status).toBe(403);

  for (const wrong of [
    { org: crypto.randomUUID() },
    { req: 'another-workload' },
    { sub: 'bot-internal-other' },
    { client_id: 'kilo-cli', req: undefined, bot_user: undefined },
    { aud: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_INFERENCE_SCOPE },
    { aud: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE },
  ]) {
    const wrongToken = await fixture.token({ ...claims, ...wrong });
    expect((await listRouters(request('GET', routers, wrongToken, search))).status).toBe(403);
  }

  const item = `${routers}/org/fixture`;
  const entries = `${item}/client-entries`;
  const context = { params: Promise.resolve({ scope: 'org', slug: 'fixture' }) };
  expect((await createRouter(request('POST', routers, token, search))).status).toBe(401);
  expect((await updateRouter(request('PATCH', item, token, search), context)).status).toBe(401);
  expect((await deleteRouter(request('DELETE', item, token, search), context)).status).toBe(401);
  expect((await registerEntry(request('POST', entries, token, search), context)).status).toBe(401);
  expect((await removeEntry(request('DELETE', entries, token, search), context)).status).toBe(401);
  expect(await db.select().from(auto_routing_custom_routers)).toEqual([]);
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
  process.env.KILO_API_BEARER_ACCEPT = 'legacy-and-uts-additive';
  process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts-additive';
  const listRequest = request('GET', 'custom-routers', token, '', organizationId);
  expect((await listRouters(listRequest)).status).toBe(200);
  const additive = await resolveGatewayBearer(listRequest.headers, 'ci-chat');
  await expect(getGatewayUserFromAuth(listRequest.headers, additive)).resolves.toMatchObject({
    user: { id: user.id },
    organizationId,
  });

  process.env.KILO_GATEWAY_BEARER_ACCEPT = 'legacy-and-uts';
  const strict = await resolveGatewayBearer(listRequest.headers, 'ci-chat');
  expect(strict).toMatchObject({ kind: 'refused', auth: { authFailedResponse: { status: 401 } } });
  for (const mode of ['legacy-and-uts', 'uts-only', 'disabled']) {
    process.env.KILO_API_BEARER_ACCEPT = mode;
    expect((await listRouters(listRequest)).status).toBe(200);
  }
});
