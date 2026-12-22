import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import {
  generateBoundedInternalServiceToken,
  generatePurposeLabelledInternalServiceToken,
} from '@/lib/auth/kilo-token-signing';
import { captureException } from '@sentry/nextjs';
import { notifyCliSessionRenamed, queueWorkspaceUpdates } from './session-events';

const mockAfter = jest.fn();
jest.mock('next/server', () => ({ after: (callback: () => Promise<void>) => mockAfter(callback) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://ingest.test.example.com',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: jest.fn().mockResolvedValue('mock-jwt-token'),
  generatePurposeLabelledInternalServiceToken: jest.fn().mockResolvedValue('mock-jwt-token'),
}));

jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (
    path: string,
    userId: string,
    request: { scope: string }
  ) => {
    const signing = jest.requireMock<typeof KiloTokenSigning>('@/lib/auth/kilo-token-signing');
    const token =
      request.scope === 'session-ingest:session-rename.notify'
        ? await signing.generatePurposeLabelledInternalServiceToken(userId, {
            audience: 'session-ingest',
            expiresIn: 60 * 60,
          })
        : await signing.generateBoundedInternalServiceToken(userId, {
            audience: 'session-ingest',
            expiresIn: 60 * 60,
          });
    return {
      url: `https://ingest.test.example.com${path}`,
      init: {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-kilo-service-authorization': 'Bearer fixture-sts-service',
        },
        redirect: 'error' as const,
      },
    };
  },
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const mockGenerateBoundedInternalServiceToken = jest.mocked(generateBoundedInternalServiceToken);
const mockGeneratePurposeLabelledToken = jest.mocked(generatePurposeLabelledInternalServiceToken);

it('queues unique workspace events in bounded authenticated batches after the response', async () => {
  mockAfter.mockClear();
  mockFetch.mockReset().mockResolvedValue({ ok: true });
  const worktreeIds = Array.from({ length: 401 }, (_, index) => `worktree_${index}`);
  queueWorkspaceUpdates({ userId: 'oauth/synthetic-owner', organizationId: null }, [
    ...worktreeIds,
    ...worktreeIds,
  ]);
  expect(mockFetch).not.toHaveBeenCalled();
  const callback = mockAfter.mock.calls[0][0];
  await callback();
  const bodies = mockFetch.mock.calls.map(([url, options]) => {
    expect(url).toBe('https://ingest.test.example.com/api/workspaces/notify');
    expect(options.headers.Authorization).toBe('Bearer mock-jwt-token');
    return JSON.parse(options.body) as { organizationId: null; worktreeIds: string[] };
  });
  expect(bodies.map(body => body.worktreeIds.length)).toEqual([200, 200, 1]);
  expect(bodies.flatMap(body => body.worktreeIds)).toEqual(worktreeIds);
});

it('records a refused workspace notification by status without logging workspace IDs', async () => {
  mockAfter.mockClear();
  mockFetch.mockReset().mockResolvedValue({ ok: false, status: 404 });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    queueWorkspaceUpdates({ userId: 'user-1', organizationId: null }, ['worktree-example']);
    await mockAfter.mock.calls[0][0]();
    expect(warn.mock.calls).toEqual([[{ event: 'workspace_update_notify_failed', status: 404 }]]);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'workspace-update-notification' },
    });
  } finally {
    warn.mockRestore();
  }
});

describe('notifyCliSessionRenamed', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
    mockGeneratePurposeLabelledToken.mockReset().mockResolvedValue('mock-jwt-token');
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
      organizationId: null,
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
      organizationId: null,
      credential: 'user_test_456',
    });

    expect(mockGeneratePurposeLabelledToken).toHaveBeenCalledWith('user_test_456', {
      audience: 'session-ingest',
      expiresIn: 60 * 60,
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/rename-notify',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer mock-jwt-token',
          'x-kilo-service-authorization': 'Bearer fixture-sts-service',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Renamed session', organization_id: null }),
        signal: expect.any(AbortSignal),
      })
    );
  });

  it('carries the committed organization tenant in the body', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ delivered: true }),
    });

    await notifyCliSessionRenamed({
      sessionId: 'ses_abc123',
      title: 'Organization title',
      organizationId: 'org_123',
      credential: 'user_123',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/rename-notify',
      expect.objectContaining({
        body: JSON.stringify({ title: 'Organization title', organization_id: 'org_123' }),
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
      organizationId: null,
      credential: 'user_123',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_with%20spaces%26special/rename-notify',
      expect.any(Object)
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
        organizationId: null,
        credential: 'user_123',
      })
    ).rejects.toThrow(
      'Session ingest rename-notify failed: 500 Internal Server Error - something broke'
    );
  });
});
