import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { KILO_CHAT_USE_SCOPE, KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { KILO_CHAT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { issueKiloChatEventServiceToken, issueKiloChatToken, type KiloChatSession } from './token';

const mockMint = jest.fn();
const mockBrowserSessionSetup = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
  existingBrowserSessionSetup: (runtime?: unknown, fetchImpl?: unknown) =>
    mockBrowserSessionSetup(runtime, fetchImpl, 'existing'),
}));
const ISSUER = 'http://localhost:8800';
const SUBJECT = 'synthetic-user';
const SID = randomUUID();
const HANDLE = 'A'.repeat(43);
const SIGNING_KEY = new Uint8Array(32);

const user = { id: SUBJECT };
const sessionDeadline = Math.floor(Date.now() / 1000) + 3600;
const session: KiloChatSession = {
  user,
  webSessionId: SID,
  utsBrowserSession: {
    handle: HANDLE,
    expiresAt: sessionDeadline,
    generation: SID,
    reservationLive: false,
    sso: null,
  },
};

const setup = {
  environment: 'development',
  issuer: ISSUER,
  appOrigin: 'http://localhost:3000',
  cookies: { session: 'kilo-web-session', transaction: 'kilo-web-tx' },
  client: { mintAccountTokenWithDeadline: mockMint },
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

beforeEach(() => {
  jest.resetAllMocks();
  mockBrowserSessionSetup.mockReturnValue(setup);
});

it('mints exactly the Kilo Chat scope from the live browser session', async () => {
  const token = await chatToken();
  mockMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });

  const result = await issueKiloChatToken(session);
  expect(result.kind).toBe('issued');
  if (result.kind !== 'issued') return;
  expect(result.response.token).toBe(token);
  expect(result.response.userId).toBe(SUBJECT);
  expect(result.response.issuer).toBe('uts');
  // The token's own expiry, not a one-hour TTL.
  expect(Date.parse(result.response.expiresAt)).toBeLessThan(Date.now() + 11 * 60 * 1000);
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: KILO_CHAT_USE_SCOPE }, undefined);
  expect(mockBrowserSessionSetup).toHaveBeenCalledWith(undefined, undefined, 'existing');
});

it('refuses a token carrying another scope', async () => {
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await chatToken({ scope: 'kilo-api:profile.read' }), sessionDeadline },
  });

  expect(await issueKiloChatToken(session)).toEqual({
    kind: 'refused',
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: null,
  });
});

it('refuses a token carrying another audience or session', async () => {
  for (const overrides of [{ aud: 'gateway' }, { sid: randomUUID() }, { sub: 'another-user' }]) {
    mockMint.mockResolvedValue({
      kind: 'ok',
      value: { token: await chatToken(overrides), sessionDeadline },
    });
    const result = await issueKiloChatToken(session);
    expect(result.kind).toBe('refused');
  }
});

it.each([issueKiloChatToken, issueKiloChatEventServiceToken])(
  'distinguishes unscoped authority from an absent session without minting',
  async issue => {
    expect(await issue({ user })).toMatchObject({ status: 401, error: 'uts_session_stale' });
    const unscoped = { user, webSessionId: SID };
    expect(await issue(unscoped)).toEqual({
      kind: 'refused',
      status: 401,
      error: 'uts_session_unscoped',
      retryAfterSeconds: null,
    });
    expect(
      await issue({
        ...unscoped,
        utsBrowserSession: {
          handle: HANDLE,
          generation: null,
          expiresAt: sessionDeadline,
          reservationLive: false,
          sso: null,
        },
      })
    ).toMatchObject({ status: 401, error: 'uts_session_unscoped' });
    expect(mockMint).not.toHaveBeenCalled();
  }
);

it('keeps a live authority reservation retryable without minting', async () => {
  const reserved = {
    ...session,
    utsBrowserSession: {
      handle: HANDLE,
      expiresAt: sessionDeadline,
      generation: SID,
      reservationLive: true,
      sso: null,
    },
  };
  expect(await issueKiloChatToken(reserved)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: 5,
  });
  expect(await issueKiloChatEventServiceToken(reserved)).toMatchObject({
    status: 503,
    error: 'event_service_token_unavailable',
    retryAfterSeconds: 5,
  });
  expect(mockMint).not.toHaveBeenCalled();
});

it('distinguishes an ended session from a retryable mint failure', async () => {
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
});

it('fails closed when the deployment has no browser-session setup', async () => {
  mockBrowserSessionSetup.mockReturnValue(null);
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
  });
});

it('mints only the Event subscription scope', async () => {
  const scope = 'event-service:events.subscribe';
  const token = await chatToken({ aud: 'event-service', scope });
  mockMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });

  expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
    kind: 'issued',
    response: { token, userId: SUBJECT, issuer: 'uts' },
  });
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope }, undefined);
});

it('refuses a Chat token returned by the Event mint', async () => {
  mockMint.mockResolvedValue({ kind: 'ok', value: { token: await chatToken(), sessionDeadline } });

  expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
    kind: 'refused',
    status: 503,
    error: 'event_service_token_unavailable',
  });
});

it('refuses Event issuance without the live browser session', async () => {
  expect(await issueKiloChatEventServiceToken({ user })).toMatchObject({
    kind: 'refused',
    status: 401,
    error: 'uts_session_stale',
  });
  expect(mockMint).not.toHaveBeenCalled();
});
