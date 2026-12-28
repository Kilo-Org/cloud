import { NextRequest } from 'next/server';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedNextAuthSessionCookie } from '@/tests/helpers/scoped-nextauth-session.helper';
import { createAccountLinkingSession } from '@/lib/account-linking-session';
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
    VERCEL: undefined,
    NEXTAUTH_URL: origin,
    VERCEL_ENV: 'development',
    VERCEL_TARGET_ENV: 'development',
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

function getError(path: string) {
  mockRequest = new NextRequest(`${origin}/api/auth/${path}`);
  const nextauth = path.split('?')[0].split('/').map(decodeURIComponent);
  return GET(mockRequest, { params: Promise.resolve({ nextauth }) });
}

test.each([
  'error?error=%0d%0aX-Inject%3A%201',
  'error?error=AccessDenied&error=bad%0avalue',
  'error?error=bad%0dvalue&error=AccessDenied',
  'error/bad%0d%0avalue',
  'error?error=bad%00value',
  'error?error=bad%09value',
  'error?error=bad%1fvalue',
  'error?error=bad%7fvalue',
  'error?error=caf%C3%A9',
  'error?error=%E2%80%A8',
])('GET /api/auth/%s rejects an unsafe error without redirecting', async path => {
  const response = await getError(path);

  expect(response.status).toBe(400);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('location')).toBe(false);
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(await response.text()).toBe('Bad Request');
});

test.each([
  ['error?error=AccessDenied', 'AccessDenied'],
  ['error', 'undefined'],
  ['error/Verification', 'Verification'],
  ['error?error=Test-_.+code~', 'Test-_. code~'],
])('GET /api/auth/%s preserves the NextAuth error redirect', async (path, error) => {
  const response = await getError(path);

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(`/users/sign_in?error=${error}`);
});

test('GET /api/auth/session reads an existing scoped session without the GitHub secret', async () => {
  const cookie = await scopedNextAuthSessionCookie(await insertTestUser());
  readSecret.mockClear();

  const response = await request(['session'], { headers: { cookie } });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    status: 'signed_in',
    family: 'nextauth',
    expires: expect.any(String),
  });
  expect(response.headers.getSetCookie()).toEqual([]);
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

test('GET /api/auth/signin/github goes to the UTS entry instead of a NextAuth session', async () => {
  const response = await request(['signin', 'github']);

  expect(response.status).toBe(303);
  const location = new URL(response.headers.get('location') ?? '', origin);
  expect(location.pathname).toBe('/api/auth/uts/start');
  expect(secretsRead()).toEqual([]);
});

test('GET /api/auth/csrf does not select a provider even with a provider-like path segment', async () => {
  const response = await request(['csrf', 'github']);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ csrfToken: expect.any(String) });
  expect(secretsRead()).toEqual(['NEXTAUTH_SECRET']);
});

test('a scoped GitHub link fails closed when its provider secret is missing', async () => {
  const user = await insertTestUser();
  const session = await scopedNextAuthSessionCookie(user);
  mockRequest = new NextRequest(origin, { headers: { cookie: session } });
  const { webSessionId } = await getUserFromSessionForCredentialIssuance();
  if (webSessionId === undefined) throw new Error('Expected an admitted scoped session');
  await createAccountLinkingSession({
    existingUserId: user.id,
    webSessionId,
    targetProvider: 'github',
  });
  const cookie = mockRequest.headers.get('cookie') ?? '';
  readSecret.mockClear();

  const response = await request(['signin', 'github'], {
    method: 'POST',
    headers: { origin, cookie },
    body: new URLSearchParams({ callbackUrl: '/connected-accounts?linked=github' }),
  });

  expect(response.status).toBe(503);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(new Set(secretsRead())).toEqual(new Set(['NEXTAUTH_SECRET', 'GITHUB_CLIENT_SECRET']));
});
