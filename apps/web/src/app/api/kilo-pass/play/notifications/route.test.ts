import { captureException } from '@sentry/nextjs';
import { OAuth2Client } from 'google-auth-library';

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { processGooglePlayKiloPassNotification } from '@/lib/kilo-pass/google-play-notifications';
import { POST } from './route';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: jest.fn(),
}));

jest.mock('@/lib/kilo-pass/google-play-notifications', () => ({
  processGooglePlayKiloPassNotification: jest.fn(),
}));

jest.mock('google-auth-library');

const mockVerifyIdToken = jest.fn();
const mockProcess = jest.mocked(processGooglePlayKiloPassNotification);
const mockGetEnvVariable = jest.mocked(getEnvVariable);

(OAuth2Client as unknown as jest.Mock).mockImplementation(() => ({
  verifyIdToken: mockVerifyIdToken,
}));

const AUDIENCE = 'https://app.example.com/api/kilo-pass/play/notifications';
const SERVICE_ACCOUNT_EMAIL = 'play-rtdn-push@example.iam.gserviceaccount.com';

function request(body: unknown, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  const req = new Request('https://app.example.com/api/kilo-pass/play/notifications', {
    method: 'POST',
    body: JSON.stringify(body),
    headers,
  });
  return req;
}

describe('POST /api/kilo-pass/play/notifications', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockProcess.mockResolvedValue({ processed: true });
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ email: SERVICE_ACCOUNT_EMAIL, email_verified: true }),
    });
    mockGetEnvVariable.mockImplementation(name => {
      if (name === 'GOOGLE_PLAY_RTDN_PUSH_AUDIENCE') return AUDIENCE;
      if (name === 'GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL') return SERVICE_ACCOUNT_EMAIL;
      return '';
    });
  });

  it('returns 401 when the Authorization bearer is missing', async () => {
    const response = await POST(request({ message: { data: 'payload' } }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('reuses a single OAuth2Client across requests while verifying each token', async () => {
    const constructorMock = OAuth2Client as unknown as jest.Mock;

    const first = await POST(request({ message: { data: 'payload' } }, 'first-token'));
    const constructorCallsAfterFirst = constructorMock.mock.calls.length;
    const second = await POST(request({ message: { data: 'payload' } }, 'second-token'));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(constructorMock.mock.calls.length).toBe(constructorCallsAfterFirst);
    expect(mockVerifyIdToken).toHaveBeenCalledTimes(2);
  });

  it('returns 401 when the OIDC token is invalid', async () => {
    mockVerifyIdToken.mockRejectedValueOnce(new Error('invalid token'));

    const response = await POST(request({ message: { data: 'payload' } }, 'bad-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockVerifyIdToken).toHaveBeenCalledWith({
      idToken: 'bad-token',
      audience: AUDIENCE,
    });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('returns 401 when GOOGLE_PLAY_RTDN_PUSH_AUDIENCE is not configured', async () => {
    mockGetEnvVariable.mockImplementation(name =>
      name === 'GOOGLE_PLAY_RTDN_PUSH_AUDIENCE' ? '' : SERVICE_ACCOUNT_EMAIL
    );

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('returns 401 when GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL is not configured', async () => {
    mockGetEnvVariable.mockImplementation(name =>
      name === 'GOOGLE_PLAY_RTDN_PUSH_AUDIENCE' ? AUDIENCE : ''
    );

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockVerifyIdToken).not.toHaveBeenCalled();
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('returns 401 when the token email does not match the service account', async () => {
    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({ email: 'attacker@example.com', email_verified: true }),
    });

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('returns 401 when the token email is not verified', async () => {
    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({ email: SERVICE_ACCOUNT_EMAIL, email_verified: false }),
    });

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('returns 401 when the token payload lacks an email', async () => {
    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({ email_verified: true }),
    });

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  function loggedAuthFailure(): Record<string, unknown> {
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [line] = warnSpy.mock.calls[0] as [string];
    expect(typeof line).toBe('string');
    return JSON.parse(line);
  }

  function loggedAuthFailureText(): string {
    return String(warnSpy.mock.calls[0]?.[0]);
  }

  it('logs structured attribution when the RTDN audience is not configured', async () => {
    mockGetEnvVariable.mockImplementation(name =>
      name === 'GOOGLE_PLAY_RTDN_PUSH_AUDIENCE' ? '' : SERVICE_ACCOUNT_EMAIL
    );

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'config_missing_audience',
    });
    expect(loggedAuthFailureText()).not.toContain(SERVICE_ACCOUNT_EMAIL);
    expect(loggedAuthFailureText()).not.toContain(AUDIENCE);
    expect(loggedAuthFailureText()).not.toContain('valid-token');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('logs structured attribution when the RTDN service account email is not configured', async () => {
    mockGetEnvVariable.mockImplementation(name =>
      name === 'GOOGLE_PLAY_RTDN_PUSH_AUDIENCE' ? AUDIENCE : ''
    );

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'config_missing_service_account_email',
    });
    expect(loggedAuthFailureText()).not.toContain(AUDIENCE);
    expect(captureException).not.toHaveBeenCalled();
  });

  it('logs email_unverified for unverified and missing token emails', async () => {
    const payloads = [
      { email: SERVICE_ACCOUNT_EMAIL, email_verified: false },
      { email_verified: true },
    ];
    for (const payload of payloads) {
      warnSpy.mockClear();
      mockVerifyIdToken.mockResolvedValueOnce({ getPayload: () => payload });

      const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

      expect(response.status).toBe(401);
      expect(loggedAuthFailure()).toEqual({
        event: 'google_play_kilo_pass_notification.auth_failed',
        route: '/api/kilo-pass/play/notifications',
        reason: 'email_unverified',
      });
      expect(loggedAuthFailureText()).not.toContain(SERVICE_ACCOUNT_EMAIL);
    }
    expect(captureException).not.toHaveBeenCalled();
  });

  it('logs email_mismatch without leaking the token email or configured email', async () => {
    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({ email: 'attacker@example.com', email_verified: true }),
    });

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'email_mismatch',
    });
    expect(loggedAuthFailureText()).not.toContain('attacker@example.com');
    expect(loggedAuthFailureText()).not.toContain(SERVICE_ACCOUNT_EMAIL);
    expect(captureException).not.toHaveBeenCalled();
  });

  it('logs bounded error name and direct error code for verifier failures', async () => {
    const error = Object.assign(new Error('raw transport secret'), { code: 'ETIMEDOUT' });
    mockVerifyIdToken.mockRejectedValueOnce(error);

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'token_verification_failed',
      errorName: 'Error',
      errorCode: 'ETIMEDOUT',
    });
    expect(loggedAuthFailureText()).not.toContain('raw transport secret');
    expect(loggedAuthFailureText()).not.toContain(AUDIENCE);
    expect(loggedAuthFailureText()).not.toContain('valid-token');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('logs bounded error code from a nested cause', async () => {
    const error = Object.assign(new Error('raw transport secret'), {
      cause: Object.assign(new Error('cause'), { code: 'ECONNRESET' }),
    });
    mockVerifyIdToken.mockRejectedValueOnce(error);

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'token_verification_failed',
      errorName: 'Error',
      errorCode: 'ECONNRESET',
    });
  });

  it('bounds unsafe error names and codes and omits an absent code', async () => {
    const unsafe = Object.assign(new Error('msg'), {
      name: 'bad name with spaces!',
      code: 'bad code with spaces!',
    });
    mockVerifyIdToken.mockRejectedValueOnce(unsafe);
    await POST(request({ message: { data: 'payload' } }, 'valid-token'));
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'token_verification_failed',
      errorName: 'Error',
      errorCode: 'Unknown',
    });

    warnSpy.mockClear();
    const tooLongName = Object.assign(new Error('msg'), {
      name: `A${'a'.repeat(100)}`,
      code: `A${'a'.repeat(100)}`,
    });
    mockVerifyIdToken.mockRejectedValueOnce(tooLongName);
    await POST(request({ message: { data: 'payload' } }, 'valid-token'));
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'token_verification_failed',
      errorName: 'Error',
      errorCode: 'Unknown',
    });

    warnSpy.mockClear();
    const noCode = new Error('msg');
    mockVerifyIdToken.mockRejectedValueOnce(noCode);
    await POST(request({ message: { data: 'payload' } }, 'valid-token'));
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'token_verification_failed',
      errorName: 'Error',
    });
  });

  it('logs NonError for non-Error thrown values', async () => {
    mockVerifyIdToken.mockRejectedValueOnce('not an error');

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(401);
    expect(loggedAuthFailure()).toEqual({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: '/api/kilo-pass/play/notifications',
      reason: 'token_verification_failed',
      errorName: 'NonError',
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('does not emit an auth failure warning on successful verification', async () => {
    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns 400 when the Pub/Sub message data is missing', async () => {
    const response = await POST(request({ message: {} }, 'valid-token'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Missing Pub/Sub message data' });
  });

  it('returns 400 when the request body is not JSON', async () => {
    const response = await POST(
      new Request('https://app.example.com/api/kilo-pass/play/notifications', {
        method: 'POST',
        body: 'not-json',
        headers: { 'content-type': 'application/json', authorization: 'Bearer valid-token' },
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Missing Pub/Sub message data' });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('processes Play notification payloads', async () => {
    const response = await POST(
      request({ message: { data: 'cGF5bG9hZA==', messageId: 'msg-1' } }, 'valid-token')
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ processed: true });
    expect(mockProcess).toHaveBeenCalledWith({
      pubsubMessage: { data: 'cGF5bG9hZA==', messageId: 'msg-1' },
    });
  });

  it('treats already-processed duplicate notifications as idempotent success', async () => {
    mockProcess.mockResolvedValueOnce({ processed: true, status: 'already_processed' });

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ processed: true, status: 'already_processed' });
  });

  it('asks Pub/Sub to retry fresh in-flight duplicate notifications', async () => {
    mockProcess.mockResolvedValueOnce({ processed: false, status: 'in_flight' });

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ processed: false, status: 'in_flight' });
  });

  it('captures processing failures without exposing details', async () => {
    const error = new Error('bad payload');
    mockProcess.mockRejectedValueOnce(error);

    const response = await POST(request({ message: { data: 'payload' } }, 'valid-token'));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to process notification' });
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'google_play_kilo_pass_notification' },
    });
  });
});
