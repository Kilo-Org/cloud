const mockBrowserSessionSetup = jest.fn();
const mockDecodeBrowserSessionCookie = jest.fn();
const mockReadBrowserAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'https://app.kilo.ai',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
  decodeBrowserSessionCookie: (...args: unknown[]) => mockDecodeBrowserSessionCookie(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadBrowserAuthority(...args),
}));

import { mintBrowserResourceToken } from './browser-resource-token';

const ISSUER = 'https://uts.kiloapps.io';
const HANDLE = 'A'.repeat(43);
const USER = { id: 'user-1' };
const ORG_ID = crypto.randomUUID();
const SESSION_ID = crypto.randomUUID();
const GATEWAY_SCOPE = 'kilo-gateway:inference';
const INPUT = {
  user: USER,
  webSessionId: SESSION_ID,
  scope: GATEWAY_SCOPE,
  cookieHeader: 'cookie',
};

function tokenWith(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'EdDSA', typ: 'at+jwt' })}.${encode(claims)}.signature`;
}

function claims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    exp: now + 600,
    aud: 'kilo-gateway',
    sub: USER.id,
    client_id: 'kilo-web',
    iat: now,
    jti: crypto.randomUUID(),
    scope: GATEWAY_SCOPE,
    sid: SESSION_ID,
    env: 'production',
    ...overrides,
  };
}

function issuedWith(overrides: Record<string, unknown> = {}, sessionDeadline?: number) {
  const tokenClaims = claims(overrides);
  const mint = jest.fn(async () => ({
    kind: 'ok',
    value: {
      token: tokenWith(tokenClaims),
      sessionDeadline: sessionDeadline ?? tokenClaims.exp,
    },
  }));
  return { mint, token: tokenWith(tokenClaims), tokenClaims };
}

function setupWith(mintAccountTokenWithDeadline: jest.Mock) {
  const unused = jest.fn();
  return {
    environment: 'production',
    issuer: ISSUER,
    redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
    appOrigin: 'https://app.kilo.ai',
    cookies: { session: 'kilo-web-authority', transaction: 'kilo-web-transaction' },
    client: {
      signRecoveryRequest: unused,
      exchangeCode: unused,
      readSession: unused,
      touchSession: unused,
      mintAccountToken: unused,
      mintAccountTokenWithDeadline,
      readSession: unused,
      endSession: unused,
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockBrowserSessionSetup.mockReturnValue(setupWith(jest.fn()));
  mockDecodeBrowserSessionCookie.mockReturnValue({ handle: HANDLE, binding: 'B'.repeat(43) });
  mockReadBrowserAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: USER.id },
    credential: 'credential',
  });
});

it('mints the exact scope for the authenticated session and returns its expiry', async () => {
  const { mint, token, tokenClaims } = issuedWith({ org: ORG_ID });
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  const result = await mintBrowserResourceToken({ ...INPUT, org: ORG_ID });

  expect(result).toEqual({
    kind: 'issued',
    token,
    expiresAt: new Date(tokenClaims.exp * 1000).toISOString(),
  });
  expect(mint).toHaveBeenCalledWith(HANDLE, { scope: GATEWAY_SCOPE, org: ORG_ID });
  expect(mockReadBrowserAuthority).toHaveBeenCalledWith('cookie', true);
});

it('mints a personal token without an organization claim', async () => {
  const { mint } = issuedWith();
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({ kind: 'issued' });
  expect(mint).toHaveBeenCalledWith(HANDLE, { scope: GATEWAY_SCOPE });
});

it('rejects a personal mint whose token carries an organization claim', async () => {
  const { mint } = issuedWith({ org: ORG_ID });
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({
    kind: 'refused',
    reason: 'unavailable',
    retryAfterSeconds: 5,
  });
});

it('refuses without an authenticated browser session id and never mints', async () => {
  const mint = jest.fn();
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  await expect(
    mintBrowserResourceToken({ ...INPUT, webSessionId: undefined })
  ).resolves.toMatchObject({ kind: 'refused', reason: 'no_session' });
  expect(mint).not.toHaveBeenCalled();
});

it.each([undefined, crypto.randomUUID()])(
  'refuses a token whose sid differs from the authenticated session',
  async sid => {
    const { mint } = issuedWith({ sid });
    mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

    await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({
      kind: 'refused',
      reason: 'unavailable',
      retryAfterSeconds: 5,
    });
  }
);

it('refuses a token that outlives the session deadline', async () => {
  const { mint, tokenClaims } = issuedWith();
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  await expect(
    mintBrowserResourceToken({ ...INPUT, webSessionId: SESSION_ID })
  ).resolves.toMatchObject({ kind: 'issued' });

  const expiring = issuedWith({}, tokenClaims.exp - 1);
  mockBrowserSessionSetup.mockReturnValue(setupWith(expiring.mint));
  await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({
    kind: 'refused',
    reason: 'unavailable',
    retryAfterSeconds: 5,
  });
});

it('refuses a mint answer without a session deadline', async () => {
  const tokenClaims = claims();
  const mint = jest.fn(async () => ({
    kind: 'ok',
    value: { token: tokenWith(tokenClaims), sessionDeadline: null },
  }));
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({
    kind: 'refused',
    reason: 'unavailable',
    retryAfterSeconds: 5,
  });
});

it.each([
  ['sso', ['sso'], 'issued'],
  ['passkey', ['passkey'], 'refused'],
] as const)('enforces the SSO requirement with a %s session', async (_label, amr, outcome) => {
  const { mint } = issuedWith();
  const setup = setupWith(mint);
  mockBrowserSessionSetup.mockReturnValue({
    ...setup,
    client: { ...setup.client, readSession: jest.fn(async () => ({ kind: 'ok', value: { amr } })) },
  });

  const result = await mintBrowserResourceToken({ ...INPUT, requireSso: true });
  if (outcome === 'issued') {
    expect(result).toMatchObject({ kind: 'issued' });
  } else {
    expect(result).toMatchObject({ kind: 'refused', reason: 'denied', error: 'sso_required' });
  }
});

it('refuses a stale session when the SSO check reads it', async () => {
  const { mint } = issuedWith();
  mockBrowserSessionSetup.mockReturnValue({
    ...setupWith(mint),
    client: {
      ...setupWith(mint).client,
      readSession: jest.fn(async () => ({ kind: 'invalid_session' })),
    },
  });
  await expect(
    mintBrowserResourceToken({ ...INPUT, requireSso: true })
  ).resolves.toMatchObject({ kind: 'refused', reason: 'no_session' });
});

it('refuses without a browser-session setup and never mints', async () => {
  const mint = jest.fn();
  mockBrowserSessionSetup.mockReturnValue(null);

  await expect(mintBrowserResourceToken({ ...INPUT, cookieHeader: null })).resolves.toMatchObject({
    kind: 'refused',
    reason: 'unavailable',
  });
  expect(mint).not.toHaveBeenCalled();
});

it('refuses a request without a live UTS authority of the same account', async () => {
  for (const authority of [
    { kind: 'unbound' },
    { kind: 'ended' },
    { kind: 'unavailable' },
    { kind: 'current', authority: { family: 'legacy', user_id: USER.id }, credential: 'c' },
    { kind: 'current', authority: { family: 'uts', user_id: 'someone-else' }, credential: 'c' },
  ]) {
    mockReadBrowserAuthority.mockResolvedValueOnce(authority);
  }
  const mint = jest.fn();
  mockBrowserSessionSetup.mockReturnValue(setupWith(mint));

  for (let index = 0; index < 5; index += 1) {
    const result = await mintBrowserResourceToken(INPUT);
    expect(result).toMatchObject({
      kind: 'refused',
      reason: index === 2 ? 'unavailable' : 'no_session',
    });
  }
  expect(mint).not.toHaveBeenCalled();
});

it('maps a UTS refusal without falling back', async () => {
  const cases = [
    [{ kind: 'invalid_session' }, { reason: 'no_session' }],
    [
      { kind: 'retryable', reason: 'rate_limited', retryAfterSeconds: 30 },
      { reason: 'unavailable' },
    ],
    [
      { kind: 'failed', reason: 'refused', error: 'org_denied', httpStatus: 403 },
      { reason: 'denied' },
    ],
    [
      { kind: 'failed', reason: 'refused', error: 'invalid_scope', httpStatus: 400 },
      { reason: 'invalid_request' },
    ],
    [
      { kind: 'failed', reason: 'upstream_error', error: null, httpStatus: 502 },
      { reason: 'unavailable' },
    ],
  ] as const;
  for (const [answer, expected] of cases) {
    const mint = jest.fn(async () => answer);
    mockBrowserSessionSetup.mockReturnValue(setupWith(mint));
    await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({
      kind: 'refused',
      ...expected,
    });
  }
});

it('rejects a token that does not name the requested scope or subject', async () => {
  for (const overrides of [
    { scope: 'kilo-api:organizations.read', aud: 'kilo-api' },
    { sub: 'someone-else' },
    { aud: 'kilo-api' },
    { client_id: 'kilo-cli' },
    { act: { sub: 'cloud-agent-next' } },
    { req: 'cloud-agent-next' },
    { bot_user: true },
    { iss: 'https://other.example' },
    { env: 'staging' },
  ]) {
    const { mint } = issuedWith(overrides);
    mockBrowserSessionSetup.mockReturnValue(setupWith(mint));
    await expect(mintBrowserResourceToken(INPUT)).resolves.toMatchObject({
      kind: 'refused',
      reason: 'unavailable',
    });
  }
});
