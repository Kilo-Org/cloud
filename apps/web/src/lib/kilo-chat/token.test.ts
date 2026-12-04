import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { KILO_CHAT_USE_SCOPE, KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { KILO_CHAT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { User } from '@kilocode/db/schema';
import {
  issueKiloChatEventServiceToken,
  issueKiloChatToken,
  kiloChatTokenIssuer,
  kiloChatTokenMode,
  type KiloChatSession,
} from './token';

const mockMint = jest.fn();
const mockBrowserSessionSetup = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: jest.fn(),
}));

const { generateApiToken } = jest.requireMock<{ generateApiToken: jest.Mock }>(
  '@/lib/auth/kilo-token-signing'
);
const { readBrowserAuthority } = jest.requireMock<{ readBrowserAuthority: jest.Mock }>(
  '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
);

const ISSUER = 'http://localhost:8800';
const SUBJECT = 'synthetic-user';
const SID = randomUUID();
const HANDLE = 'A'.repeat(43);
const SIGNING_KEY = new Uint8Array(32);
const ENV_KEY = 'KILO_CHAT_TOKEN_ISSUER';
const EVENT_ENV_KEY = 'KILO_CHAT_EVENT_TOKEN_ISSUER';

const user = { id: SUBJECT } as User;
const session: KiloChatSession = {
  user,
  browserSessionFamily: 'uts',
  scopedUtsBrowserSession: true,
  webSessionId: SID,
  webSessionPepper: null,
  cookieHeader: `kilo-web-session=${HANDLE}.none`,
};

const setup = {
  environment: 'development',
  issuer: ISSUER,
  appOrigin: 'http://localhost:3000',
  cookies: { session: 'kilo-web-session', transaction: 'kilo-web-tx' },
  client: { mintAccountToken: mockMint },
};

async function chatToken(
  overrides: Partial<{ scope: string; aud: string; sid: string; sub: string }> = {}
) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: KILO_CHAT_AUDIENCE,
    sub: SUBJECT,
    client_id: KILO_WEB_CLIENT_ID,
    sid: SID,
    scope: KILO_CHAT_USE_SCOPE,
    iat: now,
    exp: now + 600,
    env: 'development',
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(SIGNING_KEY);
}

function currentAuthority(userId = SUBJECT) {
  return {
    kind: 'current' as const,
    credential: `${HANDLE}.none`,
    authority: { user_id: userId, family: 'uts', generation: randomUUID() },
  };
}

let original: string | undefined;
let originalEvent: string | undefined;

beforeAll(() => {
  original = process.env[ENV_KEY];
  originalEvent = process.env[EVENT_ENV_KEY];
});

afterAll(() => {
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
  if (originalEvent === undefined) delete process.env[EVENT_ENV_KEY];
  else process.env[EVENT_ENV_KEY] = originalEvent;
});

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env[ENV_KEY];
  delete process.env[EVENT_ENV_KEY];
  generateApiToken.mockResolvedValue('legacy-token');
  mockBrowserSessionSetup.mockReturnValue(setup);
  readBrowserAuthority.mockResolvedValue(currentAuthority());
});

it('defaults to legacy and only `uts` selects the UTS issuer', () => {
  expect(kiloChatTokenIssuer({})).toBe('legacy');
  expect(kiloChatTokenIssuer({ [ENV_KEY]: 'legacy' })).toBe('legacy');
  expect(kiloChatTokenIssuer({ [ENV_KEY]: 'manage' })).toBe('legacy');
  expect(kiloChatTokenIssuer({ [ENV_KEY]: 'uts' })).toBe('uts');
});

it('selects the additive mode only from its exact literal', () => {
  expect(kiloChatTokenMode({})).toBe('legacy');
  expect(kiloChatTokenMode({ [ENV_KEY]: '' })).toBe('legacy');
  expect(kiloChatTokenMode({ [ENV_KEY]: 'legacy' })).toBe('legacy');
  expect(kiloChatTokenMode({ [ENV_KEY]: 'additive' })).toBe('legacy');
  expect(kiloChatTokenMode({ [ENV_KEY]: 'uts' })).toBe('uts');
  expect(kiloChatTokenMode({ [ENV_KEY]: 'legacy-and-uts-additive' })).toBe(
    'legacy-and-uts-additive'
  );
  // Additive is not the strict issuer, so the page hint stays on legacy.
  expect(kiloChatTokenIssuer({ [ENV_KEY]: 'legacy-and-uts-additive' })).toBe('legacy');
});

it('keeps the legacy Event mint by default, even when Chat opts in to UTS', async () => {
  process.env[ENV_KEY] = 'uts';

  expect(await issueKiloChatEventServiceToken({ user, cookieHeader: null })).toMatchObject({
    kind: 'issued',
    response: { token: 'legacy-token', userId: SUBJECT, issuer: 'legacy' },
  });
  expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it('mints only the Event subscription scope even when Chat is legacy', async () => {
  process.env[EVENT_ENV_KEY] = 'uts';
  const scope = 'event-service:events.subscribe';
  const token = await chatToken({ aud: 'event-service', scope });
  mockMint.mockResolvedValue({ kind: 'ok', value: token });

  expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
    kind: 'issued',
    response: { token, userId: SUBJECT, issuer: 'uts' },
  });
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope });
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses a Chat token returned by the Event mint without falling back to legacy', async () => {
  process.env[EVENT_ENV_KEY] = 'uts';
  mockMint.mockResolvedValue({ kind: 'ok', value: await chatToken() });

  expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
    kind: 'refused',
    status: 503,
    error: 'event_service_token_unavailable',
  });
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses Event issuance without the live browser session and never mints legacy', async () => {
  process.env[EVENT_ENV_KEY] = 'uts';
  expect(await issueKiloChatEventServiceToken({ user, cookieHeader: null })).toMatchObject({
    kind: 'refused',
    status: 401,
    error: 'uts_session_stale',
  });
  expect(mockMint).not.toHaveBeenCalled();
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('with the switch off mints the unchanged legacy token and never reads a session', async () => {
  const result = await issueKiloChatToken(session);
  expect(result.kind).toBe('issued');
  if (result.kind !== 'issued') return;
  // Exact old wire: main's three members, no `issuer`.
  expect(result.response).toEqual({
    token: 'legacy-token',
    expiresAt: result.response.expiresAt,
    userId: SUBJECT,
  });
  expect(Object.keys(result.response).sort()).toEqual(['expiresAt', 'token', 'userId']);
  const expiresAt = Date.parse(result.response.expiresAt);
  expect(expiresAt).toBeGreaterThan(Date.now() + 59 * 60 * 1000);
  expect(generateApiToken).toHaveBeenCalledWith(
    user,
    { tokenSource: 'kilo-chat' },
    { expiresIn: 60 * 60 }
  );
  expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it('with the switch on mints exactly the Kilo Chat scope from the live browser session', async () => {
  process.env[ENV_KEY] = 'uts';
  const token = await chatToken();
  mockMint.mockResolvedValue({ kind: 'ok', value: token });

  const result = await issueKiloChatToken(session);
  expect(result.kind).toBe('issued');
  if (result.kind !== 'issued') return;
  expect(result.response.token).toBe(token);
  expect(result.response.userId).toBe(SUBJECT);
  expect(result.response.issuer).toBe('uts');
  // The token's own expiry, not the legacy one-hour TTL.
  expect(Date.parse(result.response.expiresAt)).toBeLessThan(Date.now() + 11 * 60 * 1000);
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: KILO_CHAT_USE_SCOPE });
  expect(mockBrowserSessionSetup).toHaveBeenCalledWith(undefined, undefined, 'existing');
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses a token carrying another scope and never falls back to legacy', async () => {
  process.env[ENV_KEY] = 'uts';
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: await chatToken({ scope: 'kilo-api:profile.read' }),
  });

  const result = await issueKiloChatToken(session);
  expect(result).toEqual({
    kind: 'refused',
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: null,
  });
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses a token carrying another audience or session and never falls back to legacy', async () => {
  process.env[ENV_KEY] = 'uts';
  for (const overrides of [{ aud: 'gateway' }, { sid: randomUUID() }, { sub: 'another-user' }]) {
    mockMint.mockResolvedValue({ kind: 'ok', value: await chatToken(overrides) });
    const result = await issueKiloChatToken(session);
    expect(result.kind).toBe('refused');
  }
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses a bearer subject that carries no live UTS browser session', async () => {
  process.env[ENV_KEY] = 'uts';
  const result = await issueKiloChatToken({
    user,
    webSessionId: SID,
    webSessionPepper: null,
    cookieHeader: session.cookieHeader,
  });
  expect(result).toEqual({
    kind: 'refused',
    status: 401,
    error: 'uts_session_stale',
    retryAfterSeconds: null,
  });
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses a standalone authenticated session with no browser-session facts', async () => {
  process.env[ENV_KEY] = 'uts';
  // A NextAuth session resolved from its own cookie alone: authenticated, but not the scoped
  // browser authority this arm requires. It is refused, and nothing is minted in its place.
  for (const standalone of [
    { user, cookieHeader: null },
    { user, cookieHeader: 'next-auth.session-token=legacy' },
    { user, webSessionId: SID, cookieHeader: null },
  ] satisfies KiloChatSession[]) {
    expect(await issueKiloChatToken(standalone)).toEqual({
      kind: 'refused',
      status: 401,
      error: 'uts_session_stale',
      retryAfterSeconds: null,
    });
  }
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses when the cookie names another account or no current generation', async () => {
  process.env[ENV_KEY] = 'uts';
  readBrowserAuthority.mockResolvedValue(currentAuthority('another-user'));
  expect((await issueKiloChatToken(session)).kind).toBe('refused');

  readBrowserAuthority.mockResolvedValue({ kind: 'unbound' });
  expect(await issueKiloChatToken(session)).toMatchObject({ status: 401 });
  expect(mockMint).not.toHaveBeenCalled();
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('refuses when the browser authority cannot be read', async () => {
  process.env[ENV_KEY] = 'uts';
  readBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
  });
  expect(mockMint).not.toHaveBeenCalled();
});

it('maps an ended session and a retryable mint without minting a legacy token', async () => {
  process.env[ENV_KEY] = 'uts';
  mockMint.mockResolvedValueOnce({ kind: 'invalid_session' });
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 401,
    error: 'uts_session_stale',
  });

  mockMint.mockResolvedValueOnce({
    kind: 'retryable',
    reason: 'rate_limited',
    retryAfterSeconds: 7,
  });
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: 7,
  });
  expect(generateApiToken).not.toHaveBeenCalled();
});

it('fails closed when the switch is on but the deployment has no browser-session setup', async () => {
  process.env[ENV_KEY] = 'uts';
  mockBrowserSessionSetup.mockReturnValue(null);
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
  });
  expect(generateApiToken).not.toHaveBeenCalled();
});

describe('additive mode', () => {
  // An admitted legacy browser: the NextAuth session resolved, no scoped UTS browser session.
  const legacySessions: KiloChatSession[] = [
    { user, cookieHeader: null },
    { user, cookieHeader: 'next-auth.session-token=legacy' },
    {
      user,
      webSessionId: SID,
      webSessionPepper: null,
      cookieHeader: 'next-auth.session-token=legacy',
    },
  ];

  beforeEach(() => {
    process.env[ENV_KEY] = 'legacy-and-uts-additive';
  });

  it('keeps an admitted legacy browser on the unchanged legacy mint and never reads a UTS session', async () => {
    for (const legacy of legacySessions) {
      const result = await issueKiloChatToken(legacy);
      expect(result.kind).toBe('issued');
      if (result.kind !== 'issued') continue;
      expect(result.response).toEqual({
        token: 'legacy-token',
        expiresAt: result.response.expiresAt,
        userId: SUBJECT,
      });
      expect(Object.keys(result.response).sort()).toEqual(['expiresAt', 'token', 'userId']);
    }
    expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
    expect(readBrowserAuthority).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(generateApiToken).toHaveBeenCalledTimes(legacySessions.length);
  });

  it('keeps a verified standalone UTS session legacy and never enters the UTS arm', async () => {
    // A live standalone UTS session is admitted with family `uts` but no scoped authority marker.
    // Additive mode must not treat that as the scoped browser authority.
    const standalone: KiloChatSession = {
      user,
      browserSessionFamily: 'uts',
      webSessionId: SID,
      webSessionPepper: null,
      cookieHeader: session.cookieHeader,
    };
    const result = await issueKiloChatToken(standalone);
    expect(result.kind).toBe('issued');
    if (result.kind !== 'issued') return;
    expect(result.response).toMatchObject({ token: 'legacy-token', userId: SUBJECT });
    expect(Object.keys(result.response).sort()).toEqual(['expiresAt', 'token', 'userId']);
    expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
    expect(readBrowserAuthority).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(generateApiToken).toHaveBeenCalledTimes(1);
  });

  it('mints the scoped UTS token for the trusted current scoped UTS browser session', async () => {
    const token = await chatToken();
    mockMint.mockResolvedValue({ kind: 'ok', value: token });

    const result = await issueKiloChatToken(session);
    expect(result.kind).toBe('issued');
    if (result.kind !== 'issued') return;
    expect(result.response.token).toBe(token);
    expect(result.response.issuer).toBe('uts');
    expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: KILO_CHAT_USE_SCOPE });
    expect(generateApiToken).not.toHaveBeenCalled();
  });

  it('keeps a UTS refusal terminal and never retries the legacy mint', async () => {
    readBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });
    expect(await issueKiloChatToken(session)).toEqual({
      kind: 'refused',
      status: 503,
      error: 'kilo_chat_token_unavailable',
      retryAfterSeconds: null,
    });

    readBrowserAuthority.mockResolvedValue(currentAuthority());
    mockMint.mockResolvedValue({ kind: 'invalid_session' });
    expect(await issueKiloChatToken(session)).toEqual({
      kind: 'refused',
      status: 401,
      error: 'uts_session_stale',
      retryAfterSeconds: null,
    });
    expect(generateApiToken).not.toHaveBeenCalled();
  });

  it('keeps the Event mint legacy under additive mode, even for the scoped UTS session', async () => {
    expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
      kind: 'issued',
      response: { token: 'legacy-token', userId: SUBJECT, issuer: 'legacy' },
    });
    expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  });
});
