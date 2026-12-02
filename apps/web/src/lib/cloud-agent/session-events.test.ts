import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import { notifyCliSessionRenamed } from './session-events';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://ingest.test.example.com',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: jest.fn().mockResolvedValue('mock-jwt-token'),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const mockGenerateBoundedInternalServiceToken = jest.mocked(generateBoundedInternalServiceToken);

describe('notifyCliSessionRenamed', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  it('returns delivered on success', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ delivered: true }),
    });

    const result = await notifyCliSessionRenamed({
      sessionId: 'ses_abc123',
      title: 'New title',
      credential: 'user_123',
    });

    expect(result).toEqual({ delivered: true });
  });

  it('POSTs to rename-notify with auth, title body, and timeout', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ delivered: false }),
    });

    await notifyCliSessionRenamed({
      sessionId: 'ses_abc123',
      title: 'Renamed session',
      credential: 'user_test_456',
    });

    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('user_test_456', {
      audience: 'session-ingest',
      expiresIn: 60 * 60,
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/rename-notify',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer mock-jwt-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Renamed session' }),
        signal: expect.any(AbortSignal),
      })
    );
  });

  it('encodes session ID in URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ delivered: true }),
    });

    await notifyCliSessionRenamed({
      sessionId: 'ses_with spaces&special',
      title: 'T',
      credential: 'user_123',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_with%20spaces%26special/rename-notify',
      expect.any(Object)
    );
  });

  it('sends a minted browser bearer alone, without the workload mint or a redirect', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ delivered: true }),
    });

    const result = await notifyCliSessionRenamed({
      sessionId: 'ses_abc123',
      title: 'Personal title',
      credential: { token: 'minted-browser-token' },
    });

    expect(result).toEqual({ delivered: true });
    expect(mockGenerateBoundedInternalServiceToken).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/rename-notify',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer minted-browser-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Personal title' }),
      })
    );
  });

  it('throws on non-OK response without capturing (caller owns Sentry)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('something broke'),
    });

    await expect(
      notifyCliSessionRenamed({
        sessionId: 'ses_abc123',
        title: 'T',
        credential: 'user_123',
      })
    ).rejects.toThrow(
      'Session ingest rename-notify failed: 500 Internal Server Error - something broke'
    );
  });
});
