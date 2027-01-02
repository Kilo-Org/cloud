import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { peekAccountLinkingSession } from '@/lib/account-linking-session';
import {
  readBrowserAuthority,
  readOpenAiConnectIntent,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  buildOpenAiConnectAuthorization,
  setStandaloneOpenAiConnectCookie,
} from '@/lib/auth/openai/connect-oauth';
import { POST } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth/same-origin', () => ({
  isSameOriginSubmission: () => true,
}));
jest.mock('@/lib/account-linking-session', () => ({
  isLinkingWebSession: () => true,
  peekAccountLinkingSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'https://app.example.test',
}));
jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({
  isBlockedAccount: () => false,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionResponse: (init: {
    status: number;
    json?: unknown;
    setCookies?: readonly string[];
  }) => {
    const headers = new Headers();
    if (init.json !== undefined) headers.set('content-type', 'application/json');
    for (const cookie of init.setCookies ?? []) headers.append('set-cookie', cookie);
    return new Response(init.json === undefined ? null : JSON.stringify(init.json), {
      status: init.status,
      headers,
    });
  },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  browserReservationIsLive: () => false,
  readBrowserAuthority: jest.fn(),
  readOpenAiConnectIntent: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));
jest.mock('@/lib/auth/openai/connect', () => ({
  openAiChatGptByokPath: () => '/profile',
}));
jest.mock('@/lib/auth/openai/connect-oauth', () => ({
  buildOpenAiConnectAuthorization: jest.fn(),
  openAiConnectCorrelationKey: (state: string) => `openai-connect:${state}`,
  setStandaloneOpenAiConnectCookie: jest.fn(() => '__Host-kilo-openai-connect=binder'),
  STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS: 900,
}));

const APP = 'https://app.example.test';
const ROUTE = '/api/auth/openai/connect/start';
const state = 's'.repeat(43);
const codeVerifier = 'synthetic-code-verifier';
const nonce = 'synthetic-nonce';
const authorization = {
  url: `https://auth.openai.com/authorize?state=${state}`,
  state,
  codeVerifier,
  nonce,
  redirectUri: `${APP}/api/auth/openai/connect/callback`,
};

function start() {
  return POST(
    new NextRequest(`${APP}${ROUTE}`, {
      method: 'POST',
      headers: { cookie: '__Host-kilo-web-session=sensitive-session-value' },
    })
  );
}

function captureExceptionArguments(): unknown[] {
  return jest.mocked(captureException).mock.calls[0] ?? [];
}

function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'openai.connect.start.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

let errorSpy: jest.SpyInstance;

beforeEach(async () => {
  jest.resetAllMocks();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.mocked(peekAccountLinkingSession).mockResolvedValue({
    session: {
      existingUserId: 'user-1',
      targetProvider: 'openai',
      openAiIntent: 'connect',
      openAiIntentId: 'intent-1',
      webSessionIdHash: 'session-hash',
      organizationId: null,
    },
    fingerprint: 'fingerprint',
  } as unknown as Awaited<ReturnType<typeof peekAccountLinkingSession>>);
  const { getUserFromSessionForCredentialIssuance } = jest.mocked(
    await import('@kilocode/web-shared/lib/user/server')
  );
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
    user: { id: 'user-1' },
    webSessionId: 'web-session',
  } as unknown as Awaited<ReturnType<typeof getUserFromSessionForCredentialIssuance>>);
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: {
      user_id: 'user-1',
      binding_hash: 'binding',
      generation: 'generation',
      reservation_expires_at: null,
    } as unknown as BrowserAuthority,
    credential: 'synthetic-credential',
  });
  jest.mocked(readOpenAiConnectIntent).mockResolvedValue({
    user_id: 'user-1',
    binding_hash: 'binding',
    generation: 'generation',
  } as unknown as Awaited<ReturnType<typeof readOpenAiConnectIntent>>);
  jest.mocked(buildOpenAiConnectAuthorization).mockResolvedValue(authorization);
  jest.mocked(storeBrowserContinuation).mockResolvedValue(true);
  jest
    .mocked(setStandaloneOpenAiConnectCookie)
    .mockReturnValue('__Host-kilo-openai-connect=binder');
});

afterEach(() => {
  errorSpy.mockRestore();
});

test('authorization build failure is attributed without leaking request values', async () => {
  const failure = new Error(
    `state=${state} verifier=${codeVerifier} nonce=${nonce} cookie=sensitive-session-value`
  );
  jest.mocked(buildOpenAiConnectAuthorization).mockRejectedValue(failure);

  const response = await start();

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'OPENAI_UNAVAILABLE' });
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    event: 'openai.connect.start.error',
    route: ROUTE,
    operation: 'build_authorization',
    errorName: 'Error',
  });
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(state);
  expect(logged).not.toContain(codeVerifier);
  expect(logged).not.toContain(nonce);
  expect(logged).not.toContain('sensitive-session-value');
  expect(logged).not.toContain(failure.message);
  expect(captureException).toHaveBeenCalledTimes(1);
  const captured = captureExceptionArguments();
  expect(captured[0]).toBeInstanceOf(Error);
  expect(captured[0]).toMatchObject({
    name: 'Error',
    message: 'OpenAI connect start failed during build_authorization',
  });
  expect((captured[0] as Error).stack).not.toContain(failure.message);
  expect(captured[1]).toEqual({
    tags: { route: ROUTE, operation: 'build_authorization' },
  });
});

test('authorization build failure never forwards canary values to Sentry', async () => {
  const canaryError = Object.assign(
    new Error(
      `state=${state} verifier=${codeVerifier} nonce=${nonce} cookie=sensitive-session-value`
    ),
    {
      cause: new Error('cause-sensitive-session-value'),
      state,
      codeVerifier,
      nonce,
      cookie: 'sensitive-session-value',
    }
  );
  jest.mocked(buildOpenAiConnectAuthorization).mockRejectedValue(canaryError);

  await start();

  expect(captureException).toHaveBeenCalledTimes(1);
  const serialized = JSON.stringify(captureExceptionArguments(), (_key, value) =>
    value instanceof Error
      ? {
          ...value,
          name: value.name,
          message: value.message,
          stack: value.stack,
          cause: value.cause,
        }
      : value
  );
  for (const canary of [
    state,
    codeVerifier,
    nonce,
    'sensitive-session-value',
    'cause-sensitive-session-value',
  ]) {
    expect(serialized).not.toContain(canary);
  }
});

test('continuation store failure is attributed without leaking request values', async () => {
  const failure = new Error(
    `state=${state} verifier=${codeVerifier} nonce=${nonce} cookie=sensitive-session-value`
  );
  jest.mocked(storeBrowserContinuation).mockRejectedValue(failure);

  const response = await start();

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'START_UNAVAILABLE' });
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    event: 'openai.connect.start.error',
    route: ROUTE,
    operation: 'store_continuation',
    errorName: 'Error',
  });
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(state);
  expect(logged).not.toContain(codeVerifier);
  expect(logged).not.toContain(nonce);
  expect(logged).not.toContain('sensitive-session-value');
  expect(logged).not.toContain(failure.message);
  expect(captureException).toHaveBeenCalledTimes(1);
  const captured = captureExceptionArguments();
  expect(captured[0]).toBeInstanceOf(Error);
  expect(captured[0]).toMatchObject({
    name: 'Error',
    message: 'OpenAI connect start failed during store_continuation',
  });
  expect((captured[0] as Error).stack).not.toContain(failure.message);
  expect(captured[1]).toEqual({
    tags: { route: ROUTE, operation: 'store_continuation' },
  });
  const serialized = JSON.stringify(captured, (_key, value) =>
    value instanceof Error
      ? {
          ...value,
          name: value.name,
          message: value.message,
          stack: value.stack,
          cause: value.cause,
        }
      : value
  );
  for (const canary of [state, codeVerifier, nonce, 'sensitive-session-value', failure.message]) {
    expect(serialized).not.toContain(canary);
  }
});

test.each([
  ['a non-Error throw', 'sensitive-string-throw', 'NonError'],
  [
    'a malformed error name',
    Object.assign(new Error('state leak'), { name: 'bad name state=sensitive' }),
    'Error',
  ],
])('attributes %s with a bounded error name', async (_label, thrown, expectedName) => {
  jest.mocked(buildOpenAiConnectAuthorization).mockRejectedValue(thrown);

  await start();

  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]?.errorName).toBe(expectedName);
  expect(captureException).toHaveBeenCalledTimes(1);
  const captured = captureExceptionArguments();
  expect(captured[0]).toBeInstanceOf(Error);
  expect((captured[0] as Error).name).toBe(expectedName);
  expect(captured[1]).toEqual({
    tags: { route: ROUTE, operation: 'build_authorization' },
  });
  const serialized = JSON.stringify(captured, (_key, value) =>
    value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value
  );
  expect(serialized).not.toContain('sensitive-string-throw');
  expect(serialized).not.toContain('state leak');
  expect(serialized).not.toContain('bad name');
});

test('a non-throwing continuation store failure is quiet', async () => {
  jest.mocked(storeBrowserContinuation).mockResolvedValue(false);

  const response = await start();

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'START_UNAVAILABLE' });
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();
});
