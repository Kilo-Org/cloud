import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { GET, POST } from './route';

let mockRequest: NextRequest;
jest.mock('next/headers', () => ({
  headers: async () => mockRequest.headers,
  cookies: async () => mockRequest.cookies,
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/constants'),
  allow_fake_login: true,
}));

const origin = 'http://localhost:3000';
const signer = 'synthetic-nextauth-signer';
const readSecret = jest.fn(async (name: string) => {
  if (name === 'NEXTAUTH_SECRET') return signer;
  if (name === 'GITHUB_CLIENT_SECRET') return '';
  throw new Error(`Unexpected secret read: ${name}`);
});
const priorRead = globalThis.__kilocodeServerSecretRead;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    NEXTAUTH_URL: origin,
    VERCEL_TARGET_ENV: 'preview',
  });
  readSecret.mockClear();
  installServerSecretRead(Object.assign(readSecret, { fromSts: () => true }));
});

afterEach(() => {
  jest.restoreAllMocks();
  globalThis.__kilocodeServerSecretRead = priorRead;
});

function request(nextauth: string[], init?: ConstructorParameters<typeof NextRequest>[1]) {
  mockRequest = new NextRequest(`${origin}/api/auth/${nextauth.join('/')}`, init);
  const handler = mockRequest.method === 'POST' ? POST : GET;
  return handler(mockRequest, { params: Promise.resolve({ nextauth }) });
}

function secretsRead() {
  return readSecret.mock.calls.map(([name]) => name);
}

test('GET /api/auth/session reads a signed-in session with the GitHub secret missing', async () => {
  const token = await encode({
    secret: signer,
    token: {
      sub: 'fixture-user',
      email: 'user@example.com',
      kiloUserId: 'fixture-user',
      authProvider: 'github',
      webSessionId: 'fixture-session-id',
      webSessionPepper: 'fixture-session-pepper',
      guidedMethodKey: 'a'.repeat(64),
      guidedWorkos: {
        appOrganizationId: 'b33df69d-0f25-469a-8aa6-11a6bdff7eeb',
        workosOrganizationId: 'org_owned_fixture',
      },
    },
  });

  const response = await request(['session'], {
    headers: { cookie: `next-auth.session-token=${token}` },
  });

  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({
    user: { id: 'fixture-user', email: 'user@example.com' },
    kiloUserId: 'fixture-user',
    authProvider: 'github',
  });
  expect(body).not.toHaveProperty('webSessionId');
  expect(body).not.toHaveProperty('webSessionPepper');
  expect(body).not.toHaveProperty('guidedMethodKey');
  expect(body).not.toHaveProperty('guidedWorkos');
  expect(response.headers.getSetCookie()).toEqual(
    expect.arrayContaining([expect.stringMatching(/^next-auth\.session-token=/)])
  );
  expect(secretsRead()).toEqual(['NEXTAUTH_SECRET']);
});

test('GET /api/auth/providers lists providers without reading their credentials', async () => {
  const response = await request(['providers']);

  expect(response.status).toBe(200);
  const providers = await response.json();
  expect(Object.keys(providers)).toEqual([
    'google',
    'openai',
    ...(CLAUDE_SIGN_IN_CLIENT_ID ? ['claude'] : []),
    'anaconda',
    'apple',
    'github',
    'gitlab',
    'discord',
    'linkedin',
    'workos',
    'email',
    'passkey',
    'fake-login',
  ]);
  expect(providers.github).toEqual({
    id: 'github',
    name: 'GitHub',
    type: 'oauth',
    signinUrl: `${origin}/api/auth/signin/github`,
    callbackUrl: `${origin}/api/auth/callback/github`,
  });
  expect(providers['fake-login']).toMatchObject({ name: 'Fake Login', type: 'credentials' });
  expect(secretsRead()).toEqual(['NEXTAUTH_SECRET']);
});

test('GET /api/auth/signin/github still redirects to the sign-in page without OAuth credentials', async () => {
  const response = await request(['signin', 'github']);

  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('location') ?? '', origin);
  expect(location.pathname).toBe('/users/sign_in');
  expect(location.searchParams.get('callbackUrl')).toBe(origin);
  expect(secretsRead()).toEqual(['NEXTAUTH_SECRET']);
});

test('GET /api/auth/csrf does not select a provider even with a provider-like path segment', async () => {
  const response = await request(['csrf', 'github']);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ csrfToken: expect.any(String) });
  expect(secretsRead()).toEqual(['NEXTAUTH_SECRET']);
});

test('POST /api/auth/signin/github fails closed on the selected missing credential', async () => {
  await expect(request(['signin', 'github'], { method: 'POST' })).rejects.toMatchObject({
    reason: 'missing',
  });
  expect(secretsRead()).toEqual(['NEXTAUTH_SECRET', 'GITHUB_CLIENT_SECRET']);
});
