jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session');
  const setup = jest.fn();
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: () => setup(undefined, undefined, 'existing'),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));

import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { createKiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import {
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { POST } from './route';

const origin = 'http://localhost:3000';
const issuer = 'http://localhost:8800';
const user = defineTestUser();
const sid = randomUUID();
const handle = 'A'.repeat(43);
const mint = jest.fn();
const auth = jest.mocked(getUserFromSessionForCredentialIssuance);
const readAuthority = jest.mocked(readBrowserAuthority);

function request(headers: HeadersInit = { origin }, query = '') {
  return new Request(`${origin}/api/native-remote/token${query}`, { method: 'POST', headers });
}

async function token(claims: Record<string, unknown> = {}) {
  return new SignJWT({
    iss: issuer,
    aud: 'session-sync',
    sub: user.id,
    sid,
    client_id: 'kilo-web',
    scope: 'session-sync:grants.exchange',
    env: 'development',
    ...claims,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .setJti(randomUUID())
    .sign(new TextEncoder().encode('synthetic-preview-test-signing-key'));
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'development' });
  jest.mocked(browserSessionSetup).mockReturnValue({
    environment: 'development',
    issuer,
    appOrigin: origin,
    redirectUri: `${origin}/api/auth/uts/callback`,
    cookies: browserSessionCookieNames('development'),
    client: {
      ...createKiloWebClient({
        environment: 'development',
        issuer,
        signingKey: async () => ({ status: 'unavailable' }),
      }),
      mintAccountToken: mint,
    },
  });
  auth.mockResolvedValue({
    user,
    authFailedResponse: null,
    browserSessionFamily: 'uts',
    webSessionId: sid,
    webSessionPepper: null,
  });
  readAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: `${handle}.${browserSessionPepperBinding(null)}`,
  } as BrowserAuthorityRead);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it.each(['production', 'test'] as const)('rejects credential minting in %s', async environment => {
  jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: environment });
  expect((await POST(request())).status).toBe(403);
  expect(mint).not.toHaveBeenCalled();
});

it.each([
  new Headers({ origin: 'https://other.example' }),
  new Headers({ origin, authorization: 'Bearer unrelated' }),
])('rejects cross-origin and bearer requests before minting', async headers => {
  expect((await POST(request(headers))).status).toBe(403);
  expect(mint).not.toHaveBeenCalled();
});

it('does not mint from a revoked browser binding', async () => {
  auth.mockResolvedValue({
    user,
    authFailedResponse: null,
    browserSessionFamily: 'uts',
    webSessionId: sid,
    webSessionPepper: 'rotated-pepper',
  });
  expect((await POST(request())).status).toBe(401);
  expect(mint).not.toHaveBeenCalled();
});

it('returns only the current personal Session Sync credential without caching it', async () => {
  const value = await token();
  mint.mockResolvedValue({ kind: 'ok', value });
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ token: value });
});

it('returns the credential for only the requested organization', async () => {
  const org = randomUUID();
  const value = await token({ org });
  mint.mockResolvedValue({ kind: 'ok', value });

  const response = await POST(request({ origin }, `?org=${org}`));
  expect(mint).toHaveBeenCalledWith(handle, { scope: 'session-sync:grants.exchange', org });
  expect(await response.json()).toEqual({ token: value });

  const other = await POST(request({ origin }, `?org=${randomUUID()}`));
  expect(other.status).toBe(503);
});

it('does not mint an account token for an invalid organization parameter', async () => {
  expect((await POST(request({ origin }, '?org=not-a-uuid'))).status).toBe(400);
  expect(mint).not.toHaveBeenCalled();
});

it.each([{ sid: randomUUID() }, { sub: 'other-account' }, { org: randomUUID() }])(
  'does not expose a minted credential with a different binding',
  async claims => {
    mint.mockResolvedValue({ kind: 'ok', value: await token(claims) });
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Session Sync authorization is unavailable' });
  }
);
