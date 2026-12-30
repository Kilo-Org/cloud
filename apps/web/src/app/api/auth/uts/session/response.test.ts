import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import type { BrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  BROWSER_SESSION_CHECK_HEADER,
  BROWSER_SESSION_PATH,
  BrowserSessionAnswerSchema,
  BrowserSessionFailureResponseSchema,
  BrowserSessionUnavailableResponseSchema,
  BrowserSessionViewerAnswerSchema,
  STREAM_TICKET_REAUTH_CHECK,
} from '@/lib/auth/browser-session-check';
import { CLIENT_USER_OMITTED_KEYS } from '@/lib/user/client-user';
import type { handleBrowserSessionCheck as HandleBrowserSessionCheck } from './response';

const mockGetWithAuthority = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetWithViewer = jest.fn<(...args: unknown[]) => Promise<unknown>>();
let mockEnvironment: object | null = {};

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionStateWithAuthority: (...args: unknown[]) => mockGetWithAuthority(...args),
  getBrowserSessionStateWithViewerAndAuthority: (...args: unknown[]) => mockGetWithViewer(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session-config'
  ),
  utsBrowserSessionEnvironment: () => mockEnvironment,
}));

let handleBrowserSessionCheck: typeof HandleBrowserSessionCheck;

beforeAll(async () => {
  ({ handleBrowserSessionCheck } = await import('./response'));
});

const EXPIRES = '2026-12-27T00:00:00.000Z';

const rawUser = {
  id: 'fixture-user',
  google_user_name: 'Fixture',
  google_user_email: 'fixture@example.com',
  api_token_pepper: 'fixture-api-pepper',
  web_session_pepper: 'fixture-session-pepper',
  app_store_account_token: 'fixture-store-token',
  user_numeric_id: 1,
  can_access_factory: true,
} as unknown as User;

function signedInState(family: 'uts' | 'nextauth' = 'uts'): BrowserSessionState {
  return { status: 'signed_in', family, expires: EXPIRES, isNewUser: false };
}

function answerState(state: BrowserSessionState, user?: User) {
  mockGetWithAuthority.mockResolvedValue({ state, authorityRead: undefined });
  mockGetWithViewer.mockResolvedValue({ state, authorityRead: undefined, user });
}

function request(headers: Record<string, string> = {}) {
  return new Request(`https://example.test${BROWSER_SESSION_PATH}`, { headers });
}

describe('handleBrowserSessionCheck', () => {
  let warn: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    mockEnvironment = {};
    mockGetWithAuthority.mockReset();
    mockGetWithViewer.mockReset();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  test.each([false, true])(
    'answers a signed-in uts session with the canonical envelope (viewer=%s)',
    async includeViewer => {
      answerState(signedInState(), rawUser);

      const response = await handleBrowserSessionCheck(request(), includeViewer);
      const body: unknown = await response.json();

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(BrowserSessionAnswerSchema.parse(body)).toMatchObject({
        status: 'signed_in',
        family: 'uts',
        expires: EXPIRES,
        isNewUser: false,
      });
      const parsed = BrowserSessionViewerAnswerSchema.parse(body);
      if (includeViewer) {
        expect(parsed).toMatchObject({ status: 'signed_in', user: { id: 'fixture-user' } });
        const user = (body as { user: Record<string, unknown> }).user;
        for (const key of CLIENT_USER_OMITTED_KEYS) {
          expect(user).not.toHaveProperty(key);
        }
      } else {
        expect(body).not.toHaveProperty('user');
      }
    }
  );

  test.each([false, true])(
    'refuses a retired non-uts signed-in family as ended (viewer=%s)',
    async includeViewer => {
      answerState(signedInState('nextauth'), rawUser);

      const response = await handleBrowserSessionCheck(
        request({ [BROWSER_SESSION_CHECK_HEADER]: STREAM_TICKET_REAUTH_CHECK }),
        includeViewer
      );
      const body: unknown = await response.json();

      expect(response.status).toBe(401);
      expect(body).toEqual({ status: 'ended' });
      expect(BrowserSessionFailureResponseSchema.parse(body)).toEqual({ status: 'ended' });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'browser_session_check',
          reason: STREAM_TICKET_REAUTH_CHECK,
          outcome: 'ended',
        })
      );
    }
  );

  test.each<[BrowserSessionState, number, string]>([
    [{ status: 'signed_out' }, 401, 'signed_out'],
    [{ status: 'signed_out', retirement: 'none' }, 401, 'ended'],
    [{ status: 'refused', httpStatus: 403 }, 403, 'refused'],
  ])('answers %o with %s %s', async (state, status, outcome) => {
    answerState(state);

    const response = await handleBrowserSessionCheck(request(), false);
    const body: unknown = await response.json();

    expect(response.status).toBe(status);
    expect(body).toEqual({ status: outcome });
    expect(BrowserSessionFailureResponseSchema.parse(body)).toEqual({ status: outcome });
  });

  test('answers an unavailable session with Retry-After', async () => {
    answerState({ status: 'unavailable', retryAfterSeconds: 7 });

    const response = await handleBrowserSessionCheck(request(), true);
    const body: unknown = await response.json();

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(body).toEqual({ status: 'unavailable' });
    expect(BrowserSessionUnavailableResponseSchema.parse(body)).toEqual({ status: 'unavailable' });
  });

  test('answers an unconfigured route as not found and logs route_unavailable', async () => {
    mockEnvironment = null;

    const response = await handleBrowserSessionCheck(
      request({ [BROWSER_SESSION_CHECK_HEADER]: STREAM_TICKET_REAUTH_CHECK }),
      false
    );

    expect(response.status).toBe(404);
    expect(mockGetWithAuthority).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'browser_session_check',
        reason: STREAM_TICKET_REAUTH_CHECK,
        outcome: 'route_unavailable',
      })
    );
  });
});
