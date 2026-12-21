/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest mocks must be registered before loading the hook. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AuthenticationResponseJSON } from '@simplewebauthn/browser';

const mockStartAuthentication =
  jest.fn<(options: unknown) => Promise<AuthenticationResponseJSON>>();
const mockBrowserSupportsWebAuthn = jest.fn<() => boolean>(() => true);
const mockSignIn = jest.fn<(...args: unknown[]) => Promise<void>>(async () => {});
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => mockBrowserSupportsWebAuthn(),
  startAuthentication: (options: unknown) => mockStartAuthentication(options),
}));

jest.mock('next-auth/react', () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

const { PasskeySignInError, runPasskeySignIn } = require('./usePasskeySignIn') as {
  PasskeySignInError: new (failure: string) => Error & { failure: string };
  runPasskeySignIn: (
    callbackUrl: string,
    checkBrowserSession?: boolean
  ) => Promise<{ receipt: string } | undefined>;
};

const ASSERTION = {
  id: 'credential-id',
  rawId: 'credential-id',
  type: 'public-key',
  clientExtensionResults: {},
  response: {
    clientDataJSON: 'client-data',
    authenticatorData: 'authenticator-data',
    signature: 'signature',
  },
} as AuthenticationResponseJSON;

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body };
}

const receipt = 'r'.repeat(43);

function callBody(index: number): Record<string, unknown> {
  const call = mockFetch.mock.calls[index] as unknown as [string, { body: string }];
  return JSON.parse(call[1].body) as Record<string, unknown>;
}

beforeEach(() => {
  (globalThis as { fetch: unknown }).fetch = mockFetch;
  mockFetch.mockReset();
  mockStartAuthentication.mockReset();
  mockSignIn.mockReset();
  mockBrowserSupportsWebAuthn.mockReset();
  mockBrowserSupportsWebAuthn.mockReturnValue(true);
  mockSignIn.mockResolvedValue(undefined);
});

describe('runPasskeySignIn', () => {
  it('mints options, runs the ceremony, verifies and signs in on the callback url', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({ challengeId: 'challenge-1', options: { challenge: 'a' } })
      )
      .mockResolvedValueOnce(jsonResponse({ ticket: 'ticket-1' }));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await runPasskeySignIn('/users/after-sign-in');

    expect(callBody(0)).toEqual({ action: 'options' });
    expect(callBody(1)).toEqual({
      action: 'verify',
      challengeId: 'challenge-1',
      response: ASSERTION,
    });
    expect(mockSignIn).toHaveBeenCalledWith('passkey', {
      ticket: 'ticket-1',
      callbackUrl: '/users/after-sign-in',
    });
  });

  it.each([
    [409, 'browser_session_ended'],
    [403, 'browser_session_refused'],
    [503, 'browser_session_unavailable'],
  ] as const)(
    'stops before a passkey ceremony when the options request refuses with %s',
    async (status, failure) => {
      mockFetch.mockResolvedValueOnce(Response.json({ error: failure }, { status }));
      await expect(runPasskeySignIn('/next', true)).rejects.toMatchObject({ failure });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('/api/auth/passkey/authenticate');
      expect(mockStartAuthentication).not.toHaveBeenCalled();
      expect(mockSignIn).not.toHaveBeenCalled();
    }
  );

  it.each([
    [true, 500, 'browser_session_ended'],
    [false, 409, 'browser_session_ended'],
  ] as const)(
    'keeps an options refusal retryable unless an opted-in code and status agree (%s, %s)',
    async (optedIn, status, error) => {
      mockFetch.mockResolvedValueOnce(Response.json({ error }, { status }));
      await expect(runPasskeySignIn('/next', optedIn)).rejects.toMatchObject({
        failure: 'cancelled',
      });
      expect(mockStartAuthentication).not.toHaveBeenCalled();
    }
  );

  it.each([
    [true, 409, 'different_browser_account', 'different_browser_account'],
    [true, 409, 'browser_session_ended', 'browser_session_ended'],
    [true, 403, 'browser_session_ended', 'expired'],
    [false, 409, 'browser_session_ended', 'expired'],
    [true, 403, 'browser_session_refused', 'browser_session_refused'],
    [true, 503, 'browser_session_unavailable', 'browser_session_unavailable'],
    [true, 401, 'different_browser_account', 'expired'],
    [true, 409, 'SIGN-OUT-REQUIRED', 'expired'],
    [false, 409, 'different_browser_account', 'expired'],
  ] as const)(
    'requires an opted-in ceremony and matching status and code (%s, %s, %s)',
    async (optedIn, status, error, failure) => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
        .mockResolvedValueOnce(Response.json({ error }, { status }));
      mockStartAuthentication.mockResolvedValue(ASSERTION);

      await expect(runPasskeySignIn('/next', optedIn)).rejects.toMatchObject({ failure });
      expect(mockSignIn).not.toHaveBeenCalled();
      expect(mockFetch.mock.calls[1][1]).toMatchObject(
        optedIn
          ? {
              headers: { 'x-kilo-web-passkey-sign-in': '1' },
              mode: 'same-origin',
              redirect: 'error',
            }
          : { headers: { 'Content-Type': 'application/json' } }
      );
      if (!optedIn) {
        expect(mockFetch.mock.calls[1][1]).not.toHaveProperty('headers.x-kilo-web-passkey-sign-in');
      }
    }
  );

  it('keeps an already-current browser session without calling NextAuth', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockResolvedValueOnce(Response.json({ outcome: 'browser_session_current', receipt }));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next', true)).resolves.toEqual({ receipt });
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it('settles a ready Web sign-in before navigating, without calling NextAuth', async () => {
    const assign = jest.fn();
    Object.assign(globalThis, {
      window: { location: { origin: 'https://app.example.test', assign } },
    });
    try {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
        .mockResolvedValueOnce(Response.json({ outcome: 'browser_session_ready', receipt }))
        .mockResolvedValueOnce(Response.json({ outcome: 'browser_session_signed_in' }));
      mockStartAuthentication.mockResolvedValue(ASSERTION);

      await runPasskeySignIn('https://foreign.example.test', true);

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(callBody(2)).toEqual({
        action: 'continue',
        receipt,
        callbackUrl: 'https://foreign.example.test',
      });
      expect(assign).toHaveBeenCalledWith('/users/after-sign-in');
      expect(mockSignIn).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(globalThis, 'window');
    }
  });
  it.each([
    [false, 200, {}],
    [true, 200, {}],
    [true, 201, { receipt }],
    [true, 200, { receipt, ticket: 'unexpected-ticket' }],
  ] as const)(
    'does not accept or redeem an inconsistent already-current outcome',
    async (optedIn, status, payload) => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
        .mockResolvedValueOnce(
          Response.json({ outcome: 'browser_session_current', ...payload }, { status })
        );
      mockStartAuthentication.mockResolvedValue(ASSERTION);

      await expect(runPasskeySignIn('/next', optedIn)).rejects.toMatchObject({
        failure: 'expired',
      });
      expect(mockSignIn).not.toHaveBeenCalled();
    }
  );

  it('runs the ceremony with the options the server minted', async () => {
    const options = { challenge: 'server-challenge', rpId: 'localhost' };
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'challenge-1', options }))
      .mockResolvedValueOnce(jsonResponse({ ticket: 'ticket-1' }));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await runPasskeySignIn('/next');

    expect(mockStartAuthentication).toHaveBeenCalledWith({ optionsJSON: options });
  });

  it('reports a retryable refusal when the options request fails', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'BOOM' }, false));

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'cancelled' });
    expect(mockStartAuthentication).not.toHaveBeenCalled();
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it('reports a retryable refusal when the options request cannot be sent', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('network down'));

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'cancelled' });
  });

  it('reports a retryable refusal when the user dismisses the passkey sheet', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ challengeId: 'c', options: { challenge: 'c' } })
    );
    mockStartAuthentication.mockRejectedValue(
      Object.assign(new Error('cancelled'), { name: 'NotAllowedError' })
    );

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'cancelled' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports a retryable refusal when the browser aborts the ceremony', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ challengeId: 'c', options: { challenge: 'c' } })
    );
    mockStartAuthentication.mockRejectedValue(
      Object.assign(new Error('aborted'), { name: 'AbortError' })
    );

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'cancelled' });
  });

  it('reports a non-retryable refusal when no passkey exists for this device', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'UNKNOWN_CREDENTIAL' }, false));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'no_passkey' });
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it('reports a non-retryable refusal when the server refuses the assertion', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'VERIFICATION_FAILED' }, false));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'failed' });
  });

  // A stale or replayed challenge is fixed by minting a fresh one, so the same
  // button is a working retry.
  it.each(['CHALLENGE_EXPIRED', 'CHALLENGE_ALREADY_USED', 'WRONG_CHALLENGE'])(
    'reports a retryable refusal when the server refuses the challenge with %s',
    async error => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
        .mockResolvedValueOnce(jsonResponse({ error }, false));
      mockStartAuthentication.mockResolvedValue(ASSERTION);

      await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'expired' });
      expect(mockSignIn).not.toHaveBeenCalled();
    }
  );

  it('reports a retryable refusal when the verify response carries an unknown error code', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'SOMETHING_NEW' }, false));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'expired' });
  });

  it('reports a retryable refusal when a non-2xx verify response carries no body', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockResolvedValueOnce({ ok: false, json: async () => Promise.reject(new Error('no body')) });
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'expired' });
  });

  it('reports a retryable refusal when the verify request cannot be sent', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockRejectedValueOnce(new TypeError('network down'));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'cancelled' });
  });

  it('reports a retryable refusal when the verify response is not the expected shape', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ challengeId: 'c', options: { challenge: 'c' } }))
      .mockResolvedValueOnce(jsonResponse({}));
    mockStartAuthentication.mockResolvedValue(ASSERTION);

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'expired' });
  });

  it('reports a retryable refusal when the options payload is malformed', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ options: {} }));

    await expect(runPasskeySignIn('/next')).rejects.toMatchObject({ failure: 'cancelled' });
  });

  it('tags every refusal with the passkey error type', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({}, false));

    await expect(runPasskeySignIn('/next')).rejects.toBeInstanceOf(PasskeySignInError);
  });
});
