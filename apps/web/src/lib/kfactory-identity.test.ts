import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  github_app_installations,
  organization_memberships,
  organization_sso_domains,
  platform_integrations,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  factoryAccessRequest,
  factoryAccessResponse,
  factoryCloudPort,
  factoryDevCallbackUri,
  factoryIdentitySecret,
} from '@kilocode/worker-utils/factory-dev-inventory';
import { GET as authorize } from '@/app/kfactory-auth/route';
import { GET as ready } from '@/app/api/kfactory-auth/ready/route';
import { POST as exchange } from '@/app/api/kfactory-auth/exchange/route';
import { POST as access } from '@/app/api/kfactory-auth/access/route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
const mockData = new Map<string, string>();
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({
    ping: async () => 'PONG',
    set: async (key: string, value: string) => {
      mockData.set(key, value);
      return 'OK';
    },
    get: async (key: string) => mockData.get(key),
    getdel: async (key: string) => {
      const value = mockData.get(key);
      mockData.delete(key);
      return value;
    },
  }),
}));

const origin = 'http://localhost:3000';
const redirectUri = 'http://localhost:8788/auth/callback';
const environment = 'development';
const random = () => randomBytes(32).toString('base64url');
const secret = random();
const headers = {
  host: 'localhost:3000',
  authorization: `Bearer ${secret}`,
  'content-type': 'application/json',
};
const verifier = random();
const state = random();
const cookie = 'kilo-web-authority-1=fixture';
const auth = jest.mocked(getUserFromSessionForCredentialIssuance);
const kiloUserId = 'dev:fixture';
const expiry = Date.now() + 3600000;
let alpha: string;
let beta: string;

function start(overrides: Record<string, string> = {}, extra: Record<string, string> = { cookie }) {
  const query = new URLSearchParams({
    environment,
    redirect_uri: redirectUri,
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    ...overrides,
  });
  return authorize(
    new Request(`${origin}/kfactory-auth?${query}`, { headers: { host: headers.host, ...extra } })
  );
}
function post(action: 'exchange' | 'access', input: object, extra: Record<string, string> = {}) {
  return (action === 'access' ? access : exchange)(
    new Request(`${origin}/api/kfactory-auth/${action}`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify({ environment, redirectUri, ...input }),
    })
  );
}
async function codeRequest() {
  const response = await start();
  expect(response.status).toBe(302);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const callback = new URL(response.headers.get('location') ?? '');
  expect(callback.origin + callback.pathname).toBe(redirectUri);
  expect(callback.searchParams.get('state')).toBe(state);
  return { code: callback.searchParams.get('code'), state, verifier };
}
async function login() {
  const response = await post('exchange', await codeRequest());
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const result = await response.json();
  expect(result).toEqual({
    kiloUserId,
    displayName: 'Kilo user',
    loginId: expect.stringMatching(/^L[\w-]{42}$/),
    expiresAt: expiry,
    state,
    redirectUri,
    environment,
  });
  return { kiloUserId, loginId: result.loginId };
}

beforeEach(async () => {
  const user = await insertTestUser({ id: kiloUserId, google_user_name: 'redact@example.test' });
  alpha = (await createTestOrganization('Alpha', user.id, 0)).id;
  beta = (await createTestOrganization('Beta', user.id, 0)).id;
  auth.mockImplementation(async options => {
    if (!options?.includeVerifiedExpiry || options.requestHeaders?.get('cookie') !== cookie)
      throw new Error('Missing session proof');
    return {
      user,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: 'session',
      verifiedExpiresAt: new Date(expiry).toISOString(),
    } as Awaited<ReturnType<typeof getUserFromSessionForCredentialIssuance>>;
  });
  mockData.clear();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: 'development',
    UTS_BROWSER_SESSIONS: 'on',
    NEXTAUTH_URL: origin,
    APP_URL_OVERRIDE: origin,
    NEXT_DEV_HOSTNAME: '127.0.0.1',
    KILO_DEV_ORIGIN: origin,
    FACTORY_WORKFLOW_DEV_DEPLOYMENT: 'local-factory',
    UPSTASH_REDIS_REST_URL: 'http://localhost:8079',
    FACTORY_IDENTITY_DEV_SECRET: secret,
    FACTORY_IDENTITY_DEV_ORGANIZATION_IDS: `${alpha},${beta}`,
    FACTORY_GITHUB_DEV_ORIGIN: 'http://127.0.0.1:4790',
    FACTORY_CLOUD_PORT: '8788',
  });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await cleanupDbForTest();
});

it('requires a registered local deployment and browser-free authenticated server calls', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async url => Response.json({ issuer: new URL(String(url)).origin }))
    .mockRejectedValueOnce(new Error('offline'));
  const probe = (extra: Record<string, string> = {}) =>
    ready(new Request(`${origin}/api/kfactory-auth/ready`, { headers: { ...headers, ...extra } }));
  await expect((await probe()).json()).resolves.toEqual({
    contract: 'factory-identity-v1',
    environment,
  });
  const invalidHeaders: Record<string, string>[] = [
    { authorization: '' },
    { origin: 'https://example.org' },
    { cookie },
    { 'sec-fetch-mode': 'cors' },
    { host: 'example.org' },
  ];
  expect((await probe()).status).toBe(503);
  for (const extra of invalidHeaders) expect((await probe(extra)).status).toBe(404);
  for (const name of [
    'FACTORY_IDENTITY_DEV_SECRET',
    'FACTORY_IDENTITY_DEV_ORGANIZATION_IDS',
    'FACTORY_GITHUB_DEV_ORIGIN',
    'FACTORY_CLOUD_PORT',
    'KILO_DEV_ORIGIN',
    'NEXT_DEV_HOSTNAME',
    'VERCEL',
    'NODE_ENV',
    'UPSTASH_REDIS_REST_URL',
  ]) {
    const previous = process.env[name];
    process.env[name] = 'invalid';
    expect((await probe()).status).toBe(404);
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
});
it.each([200, 502])('rejects and cancels unusable issuer metadata with status %i', async status => {
  const cancel = jest.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(16_385));
    },
    cancel,
  });
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status }));
  const response = await ready(
    new Request('http://127.0.0.1:3000/api/kfactory-auth/ready', { headers })
  );
  expect(response.status).toBe(503);
  expect(cancel).toHaveBeenCalledTimes(1);
});
it('resumes sign-in through Web and ends the UTS form navigation before crossing ports', async () => {
  const signedOut = await start({}, {});
  expect(signedOut.headers.get('location')).toContain(
    `${origin}/users/sign_in?uts=1&callbackPath=`
  );
  const returnPath = new URL(signedOut.headers.get('location') ?? '').searchParams.get(
    'callbackPath'
  );
  expect(returnPath).toMatch(/^\/kfactory-auth\?resume=[\w-]{43}$/);
  const resume = (method = 'GET', extra: Record<string, string> = {}) =>
    authorize(
      new Request(`http://127.0.0.1:3000${returnPath}`, {
        method,
        headers: { host: headers.host, cookie, 'sec-fetch-mode': 'navigate', ...extra },
      })
    );
  expect((await resume('HEAD')).status).toBe(400);
  expect((await resume('GET', { authorization: 'Bearer ignored' })).status).toBe(400);
  expect((await resume('GET', { 'sec-purpose': 'prefetch' })).status).toBe(400);
  expect(auth).not.toHaveBeenCalled();
  auth.mockRejectedValueOnce(new Error('Session check unavailable'));
  expect((await resume()).status).toBe(503);
  const results = await Promise.all([resume(), resume()]);
  expect(results.map(result => result.status).sort()).toEqual([200, 400]);
  const handoff = results.find(result => result.status === 200);
  expect((await resume()).status).toBe(400);
  expect(handoff?.headers.get('referrer-policy')).toBe('no-referrer');
  expect(handoff?.headers.get('x-frame-options')).toBe('DENY');
  expect(handoff?.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(await handoff?.text()).toContain(`${redirectUri}?code=`);
});
it('rejects outstanding codes and proofs after a deployment change', async () => {
  const active = await login();
  const pending = await codeRequest();
  process.env.FACTORY_WORKFLOW_DEV_DEPLOYMENT = 'different-deployment';
  expect((await post('exchange', pending)).status).toBe(400);
  await expect((await post('access', active)).json()).resolves.toEqual({ status: 'revoked' });
});
it('binds code to exact S256 request and atomically admits one concurrent redemption', async () => {
  const invalidParams: Record<string, string>[] = [
    { state: 'bad' },
    { code_challenge_method: 'plain' },
    { environment: 'hosted' },
    { redirect_uri: `${redirectUri}/` },
  ];
  for (const input of invalidParams) expect((await start(input)).status).toBe(400);
  const data = await codeRequest();
  for (const mismatch of [
    { state: random() },
    { verifier: random() },
    { redirectUri: `${redirectUri}/` },
    { environment: 'hosted' },
  ])
    expect((await post('exchange', { ...data, ...mismatch })).status).toBe(400);
  const results = await Promise.all([post('exchange', data), post('exchange', data)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 400]);
  expect((await post('exchange', data)).status).toBe(400);
  expect(JSON.stringify([...mockData])).not.toContain(cookie);
});
it('distinguishes a failed session check from revocation, swapped subjects, and expiry', async () => {
  const data = await login();
  auth.mockRejectedValueOnce(new Error('unavailable'));
  expect((await post('access', data)).status).toBe(503);
  for (const change of [{ loginId: random() }, { kiloUserId: 'other' }])
    await expect((await post('access', { ...data, ...change })).json()).resolves.toEqual({
      status: 'revoked',
    });
  auth.mockResolvedValueOnce({ user: null } as Awaited<
    ReturnType<typeof getUserFromSessionForCredentialIssuance>
  >);
  await expect((await post('access', data)).json()).resolves.toEqual({ status: 'revoked' });
  const pending = await codeRequest();
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  expect((await post('exchange', pending)).status).toBe(400);
  jest.spyOn(Date, 'now').mockReturnValue(expiry);
  await expect((await post('access', data)).json()).resolves.toEqual({ status: 'revoked' });
});
it('isolates organizations and rechecks SSO, suspended apps and removed membership', async () => {
  const data = await login();
  const inventory = async () => (await post('access', data)).json();
  const installation = crypto.randomUUID();
  const integrationId = crypto.randomUUID();
  await db.insert(github_app_installations).values({
    id: installation,
    github_app_type: 'standard',
    installation_id: '1001',
    account_login: 'example-alpha',
    account_type: 'Organization',
    lifecycle_state: 'active',
    repository_access: 'selected',
  });
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_organization_id: alpha,
    platform: 'github',
    integration_type: 'app',
    integration_status: 'active',
    github_connection_role: 'workflow',
    github_app_type: 'standard',
    platform_installation_id: '1001',
    github_installation_id: installation,
  });
  await db
    .insert(organization_sso_domains)
    .values({ organization_id: beta, domain: 'beta.example.test' });
  const allowed = { id: alpha, name: 'Alpha', eligible: true, ssoMet: true, integrationId };
  const denied = { id: beta, name: 'Beta', eligible: true, ssoMet: false, integrationId: null };
  expect(await inventory()).toEqual({
    status: 'active',
    kiloUserId,
    organizations: expect.arrayContaining([allowed, denied]),
  });
  await db
    .update(github_app_installations)
    .set({ lifecycle_state: 'suspended' })
    .where(eq(github_app_installations.id, installation));
  expect((await inventory()).organizations).toContainEqual({ ...allowed, integrationId: null });
  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, alpha));
  expect((await inventory()).organizations).toEqual([denied]);
});

it('shares one KFactory identity contract between Web and the token service', () => {
  expect(factoryCloudPort.parse(undefined)).toBe('8788');
  expect(factoryDevCallbackUri('8788')).toBe(redirectUri);
  expect(factoryCloudPort.safeParse('8787').success).toBe(false);
  expect(factoryIdentitySecret.safeParse(secret).success).toBe(true);
  expect(factoryIdentitySecret.safeParse('a'.repeat(43)).success).toBe(false);
  expect(
    factoryAccessRequest.safeParse({
      kiloUserId,
      loginId: 'b'.repeat(43),
      redirectUri,
      environment,
    }).success
  ).toBe(true);
  expect(
    factoryAccessRequest.safeParse({
      kiloUserId,
      loginId: 'b'.repeat(43),
      redirectUri,
      environment,
      extra: true,
    }).success
  ).toBe(false);
  expect(factoryAccessResponse.safeParse({ status: 'revoked' }).success).toBe(true);
  expect(factoryAccessResponse.safeParse({ status: 'active', kiloUserId }).success).toBe(false);
});
