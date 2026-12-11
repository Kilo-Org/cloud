import { randomUUID } from 'node:crypto';

const ISSUER = 'http://localhost:8819';
const USER_ID = 'user-1';
const WEB_SESSION_ID = randomUUID();
const DELETE_SCOPE = 'session-ingest:sessions.delete-personal';
const COOKIE = 'kilocode-session-cookie';

const mockBrowserSessionSetup = jest.fn();
const mockReadBrowserAuthority = jest.fn();
const mockDecodeBrowserSessionCookie = jest.fn();
const mockIsBrowserSessionBindingCurrent = jest.fn();
const mockMintAccountToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
  SESSION_INGEST_WORKER_URL: 'http://localhost:8821',
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: () => mockBrowserSessionSetup(),
  decodeBrowserSessionCookie: (value: string) => mockDecodeBrowserSessionCookie(value),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  isBrowserSessionBindingCurrent: (binding: string, pepper: string | null) =>
    mockIsBrowserSessionBindingCurrent(binding, pepper),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (cookieHeader: string | null, secure: boolean) =>
    mockReadBrowserAuthority(cookieHeader, secure),
}));

import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import {
  isExpectedSessionIngestCredentialFailure,
  isSessionIngestCredentialUnavailableError,
} from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import type { SessionIngestCredentialUnavailableError } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import { sessionIngestUserCredential } from './interactive-session-ingest';

function setup(overrides: Record<string, unknown> = {}) {
  return {
    environment: 'development',
    issuer: ISSUER,
    client: { mintAccountToken: (...args: unknown[]) => mockMintAccountToken(...args) },
    ...overrides,
  };
}

function accessToken(overrides: Record<string, unknown> = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [
    encode({ alg: 'none', typ: 'JWT' }),
    encode({
      iss: ISSUER,
      env: 'development',
      client_id: 'kilo-web',
      aud: 'session-ingest',
      scope: DELETE_SCOPE,
      sid: WEB_SESSION_ID,
      sub: USER_ID,
      iat: now,
      exp: now + 600,
      jti: randomUUID(),
      ...overrides,
    }),
    'signature',
  ].join('.');
}

function browserContext() {
  return {
    user: { id: USER_ID } as unknown as User,
    interactiveUtsBrowser: true as const,
    headersList: new Headers({ cookie: COOKIE }),
    webSessionId: WEB_SESSION_ID,
    webSessionPepper: 'pepper-1',
  };
}

function countedLines(): Record<string, unknown>[] {
  return jest
    .mocked(console.log)
    .mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

function onlyCountedLine(): Record<string, unknown> {
  const lines = countedLines();
  expect(lines).toHaveLength(1);
  return lines[0]!;
}

async function failure(): Promise<unknown> {
  return sessionIngestUserCredential(browserContext(), null, 'delete').catch(
    (cause: unknown) => cause
  );
}

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockBrowserSessionSetup.mockReset().mockReturnValue(setup());
  mockReadBrowserAuthority.mockReset().mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: USER_ID },
    credential: 'handle.binding',
  });
  mockDecodeBrowserSessionCookie.mockReset().mockReturnValue({
    handle: 'handle',
    binding: 'binding',
  });
  mockIsBrowserSessionBindingCurrent.mockReset().mockReturnValue(true);
  mockMintAccountToken.mockReset().mockResolvedValue({ kind: 'ok', value: accessToken() });
});

describe('sessionIngestUserCredential', () => {
  test('returns the minted bearer for a current browser authority', async () => {
    const minted = accessToken();
    mockMintAccountToken.mockResolvedValue({ kind: 'ok', value: minted });

    await expect(sessionIngestUserCredential(browserContext(), null, 'delete')).resolves.toEqual({
      token: minted,
    });
    expect(mockMintAccountToken).toHaveBeenCalledWith('handle', { scope: DELETE_SCOPE });
    expect(countedLines()).toHaveLength(0);
  });

  test('answers a rate-limited mint as the typed retryable class with the issuer Retry-After', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'retryable',
      reason: 'rate_limited',
      retryAfterSeconds: 34,
    });

    const error = await failure();

    expect(isSessionIngestCredentialUnavailableError(error)).toBe(true);
    const typed = error as SessionIngestCredentialUnavailableError;
    expect(typed.code).toBe('SERVICE_UNAVAILABLE');
    expect(typed.stage).toBe('mint');
    expect(typed.reason).toBe('rate_limited');
    expect(typed.retryAfterSeconds).toBe(34);
    expect(isExpectedSessionIngestCredentialFailure(error)).toBe(true);
    expect(onlyCountedLine()).toEqual({
      type: 'session_ingest_credential_unavailable',
      operation: 'delete',
      stage: 'mint',
      reason: 'rate_limited',
      retryAfterSeconds: 34,
    });
  });

  test('keeps an unexplained issuer 503 reportable while preserving its Retry-After', async () => {
    // The issuer answers 503 both for an outage and for a deployment whose `kilo-web`
    // client is missing or invalid, so the retry hint is kept but the failure reports.
    mockMintAccountToken.mockResolvedValue({
      kind: 'retryable',
      reason: 'unavailable',
      retryAfterSeconds: 60,
    });

    const error = await failure();

    const typed = error as SessionIngestCredentialUnavailableError;
    expect(isSessionIngestCredentialUnavailableError(error)).toBe(true);
    expect(typed.stage).toBe('mint');
    expect(typed.retryAfterSeconds).toBe(60);
    expect(isExpectedSessionIngestCredentialFailure(error)).toBe(false);
    expect(onlyCountedLine()).toMatchObject({
      operation: 'delete',
      stage: 'mint',
      reason: 'unavailable',
      retryAfterSeconds: 60,
    });
  });

  test('answers an unreadable browser authority as the typed retryable class', async () => {
    mockReadBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });

    const error = await failure();

    expect(isSessionIngestCredentialUnavailableError(error)).toBe(true);
    expect((error as SessionIngestCredentialUnavailableError).stage).toBe('browser_authority');
    expect(onlyCountedLine()).toMatchObject({
      operation: 'delete',
      stage: 'browser_authority',
      reason: 'authority_unavailable',
    });
  });

  test('keeps a refused authorization typed as FORBIDDEN and out of the dropped class', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
      reason: 'refused',
      error: 'access_denied',
      httpStatus: 403,
    });

    const error = await failure();

    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe('FORBIDDEN');
    expect((error as TRPCError).message).toBe('Session Ingest authorization was refused');
    expect(isSessionIngestCredentialUnavailableError(error)).toBe(false);
    expect(onlyCountedLine()).toMatchObject({
      operation: 'delete',
      stage: 'mint',
      reason: 'refused',
    });
  });

  test('names a worker URL mismatch and keeps it out of the dropped class', async () => {
    mockBrowserSessionSetup.mockReturnValue(setup({ environment: 'production' }));

    const error = await failure();

    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    expect(isSessionIngestCredentialUnavailableError(error)).toBe(false);
    expect(onlyCountedLine()).toMatchObject({
      operation: 'delete',
      stage: 'configuration',
      reason: 'worker_url_mismatch',
    });
    expect(mockMintAccountToken).not.toHaveBeenCalled();
  });

  test('names the claim that failed and keeps it out of the dropped class', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'ok',
      value: accessToken({ env: 'production' }),
    });

    const error = await failure();

    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    expect(isSessionIngestCredentialUnavailableError(error)).toBe(false);
    expect(onlyCountedLine()).toMatchObject({
      operation: 'delete',
      stage: 'claims',
      reason: 'env',
    });
  });

  test('never reads a user, session or cookie value into the counted line', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'retryable',
      reason: 'rate_limited',
      retryAfterSeconds: 34,
    });

    await failure();

    const serialized = JSON.stringify(countedLines());
    expect(serialized).not.toContain(USER_ID);
    expect(serialized).not.toContain(WEB_SESSION_ID);
    expect(serialized).not.toContain(COOKIE);
  });
});
