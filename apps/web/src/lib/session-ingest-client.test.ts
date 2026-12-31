import { captureException } from '@sentry/nextjs';
// The client deadline the upstream budget must stay under. Imported from source
// rather than restated so the two constants can never drift apart.
import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';
import { createHash } from 'node:crypto';
import { SESSION_DELETE_ATTEMPT_ID_HEADER } from '@kilocode/worker-utils/session-delete-attempt';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import { SessionIngestCredentialUnavailableError } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
} from './bounded-service-fetch';
import type { SessionSnapshot } from './session-ingest-client';
import {
  fetchSessionDiff,
  fetchSessionSnapshot,
  fetchSessionMessages,
  fetchSessionMessagesPage,
  deleteSession,
  shareSession,
  SessionShareTooLargeError,
  SessionIngestAuthDeniedError,
  SessionIngestUnavailableError,
  sessionIngestResponseHeaders,
  sessionIngestTrpcError,
  unshareSession,
  fetchSharedSession,
  fetchSharedSessionMetadata,
  fetchSharedSessionSnapshot,
  fetchSharedSessionWithMetadata,
  invalidateSharedSessionCache,
  SHARED_SESSION_CACHE_MAX_BYTES,
  SHARED_SESSION_CACHE_MAX_ENTRIES,
  SHARED_SESSION_CACHE_MAX_ENTRY_BYTES,
  SHARED_SESSION_CACHE_TTL_MS,
} from './session-ingest-client';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://ingest.test.example.com',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: jest.fn().mockResolvedValue('mock-jwt-token'),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const mockCaptureException = jest.mocked(captureException);
const mockGenerateBoundedInternalServiceToken = jest.mocked(generateBoundedInternalServiceToken);

function makeSnapshot(
  messages: Array<{
    role: string;
    parts: Array<{ type: string; text?: string; id?: string }>;
  }>,
  info: SessionSnapshot['info'] = {}
): SessionSnapshot {
  return {
    info,
    messages: messages.map((m, i) => ({
      info: { id: `msg_${i}`, role: m.role },
      parts: m.parts.map((p, j) => ({
        id: p.id ?? `part_${i}_${j}`,
        type: p.type,
        ...(p.text !== undefined ? { text: p.text } : {}),
      })),
    })),
  };
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'internal-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('fetchSessionSnapshot', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  it('returns parsed snapshot with session model metadata on 200 response', async () => {
    const snapshot = makeSnapshot(
      [{ role: 'assistant', parts: [{ type: 'text', text: 'hello' }] }],
      {
        id: 'ses_abc123',
        title: 'Remote session',
        model: {
          providerID: 'anthropic',
          id: 'claude-sonnet-4',
          variant: 'thinking',
        },
      }
    );

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    const result = await fetchSessionSnapshot('ses_abc123', 'user_123');

    expect(result).toEqual(snapshot);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/export',
      expect.objectContaining({
        headers: { Authorization: 'Bearer mock-jwt-token' },
      })
    );
  });

  it('validates session model metadata', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          info: {
            id: 'ses_abc123',
            model: { providerID: 'anthropic', id: 42, variant: 'thinking' },
          },
          messages: [],
        }),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).rejects.toThrow();
  });

  it('accepts worker-shaped snapshots with optional metadata and unknown keys', async () => {
    const snapshot = {
      info: { extra: 'kept' },
      messages: [
        {
          info: { id: 'msg_0', role: 'assistant', extra: 'kept' },
          parts: [{ id: 'part_0', type: 'text', text: 'hello', extra: 'kept' }],
        },
      ],
    };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).resolves.toEqual(snapshot);
  });

  it('normalizes stored parts missing an id while preserving other fields', async () => {
    const snapshot = {
      info: { id: 'ses_abc123' },
      messages: [
        {
          info: { id: 'msg_0', role: 'assistant' },
          parts: [
            { type: 'file', filename: 'screenshot.png', extra: 'kept' },
            { id: 'part_with_id', type: 'text', text: 'world' },
          ],
        },
      ],
    };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).resolves.toEqual({
      info: { id: 'ses_abc123' },
      messages: [
        {
          info: { id: 'msg_0', role: 'assistant' },
          parts: [
            { id: 'prt_snapshot_0_0', type: 'file', filename: 'screenshot.png', extra: 'kept' },
            { id: 'part_with_id', type: 'text', text: 'world' },
          ],
        },
      ],
    });
  });

  it('keeps synthetic part ids unique without rewriting existing ids', async () => {
    const snapshot = {
      info: {},
      messages: [
        {
          info: { id: 'msg_0' },
          parts: [
            { id: 'prt_snapshot_0_1', type: 'text', text: 'existing' },
            { type: 'text', text: 'missing' },
          ],
        },
        {
          info: { id: 'msg_1' },
          parts: [{ type: 'text', text: 'another missing' }],
        },
      ],
    };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    const parsed = await fetchSessionSnapshot('ses_abc123', 'user_123');

    expect(parsed?.messages[0]?.parts.map(part => part.id)).toEqual([
      'prt_snapshot_0_1',
      'prt_snapshot_0_1_1',
    ]);
    expect(parsed?.messages[1]?.parts.map(part => part.id)).toEqual(['prt_snapshot_1_0']);
  });

  it('rejects non-string part ids and missing message ids', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          info: {},
          messages: [
            {
              info: { id: 'msg_0' },
              parts: [{ id: 42, type: 'text', text: 'bad id' }],
            },
          ],
        }),
    });
    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).rejects.toThrow();

    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          info: {},
          messages: [
            {
              info: {},
              parts: [{ type: 'text', text: 'missing message id' }],
            },
          ],
        }),
    });
    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).rejects.toThrow();
  });

  it('reads malformed optional message and part metadata as absent', async () => {
    const snapshot = {
      info: {},
      messages: [
        {
          info: { id: 'msg_0', role: null },
          parts: [
            { id: 'part_0', type: 'text', text: 'hello' },
            { id: 'part_1', type: 'text', text: null },
            { id: 'part_2', type: 42 },
          ],
        },
      ],
    };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).resolves.toEqual({
      info: {},
      messages: [
        {
          info: { id: 'msg_0', role: undefined },
          parts: [
            { id: 'part_0', type: 'text', text: 'hello' },
            { id: 'part_1', type: 'text', text: undefined },
            { id: 'part_2', type: undefined },
          ],
        },
      ],
    });
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

    const result = await fetchSessionSnapshot('ses_nonexistent', 'user_123');
    expect(result).toBeNull();
  });

  it('throws and reports to Sentry on 500', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('something broke'),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).rejects.toThrow(
      'Session ingest export failed: 500 Internal Server Error - something broke'
    );

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'export' },
        extra: { sessionId: 'ses_abc123', status: 500 },
      })
    );
  });

  it('throws on 401', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: () => Promise.resolve('invalid token'),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).rejects.toThrow(
      'Session ingest export failed: 401 Unauthorized - invalid token'
    );
  });

  it('encodes session ID in URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(makeSnapshot([])),
    });

    await fetchSessionSnapshot('ses_with spaces&special', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_with%20spaces%26special/export',
      expect.any(Object)
    );
  });

  it('generates token for the given userId', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(makeSnapshot([])),
    });

    await fetchSessionSnapshot('ses_abc123', 'user_test_456');

    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('user_test_456', {
      audience: 'session-ingest',
      expiresIn: 60 * 60,
    });
  });

  it('uses the generated token in the Authorization header', async () => {
    mockGenerateBoundedInternalServiceToken.mockResolvedValue('custom-test-token');

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(makeSnapshot([])),
    });

    await fetchSessionSnapshot('ses_abc123', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: { Authorization: 'Bearer custom-test-token' },
      })
    );
  });
});

describe('deleteSession', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  it('resolves successfully on 200', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await expect(deleteSession('ses_abc123', 'user_123')).resolves.toBe('complete');
  });

  it('reports a committed delete awaiting physical cleanup as pending', async () => {
    mockFetch.mockResolvedValue(
      Response.json({ success: true, cleanup: 'pending' }, { status: 202 })
    );
    await expect(deleteSession('ses_abc123', { token: 'uts-token' })).resolves.toBe('pending');
  });

  it('calls DELETE on the correct URL', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await deleteSession('ses_abc123', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('sends an exact Cloud ID to the managed-personal DELETE without redirect fallback', async () => {
    const cloudId = 'workspace_12345678-1234-4234-9234-123456789abc';
    mockFetch.mockResolvedValue(new Response(null, { status: 202 }));
    await expect(
      deleteSession('ses_abc123', 'user_123', { personalCloudSessionId: cloudId })
    ).resolves.toBe('pending');
    expect(mockFetch).toHaveBeenCalledWith(
      `https://ingest.test.example.com/api/session/ses_abc123/managed-personal?cloudAgentSessionId=${cloudId}`,
      expect.objectContaining({
        method: 'DELETE',
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: 'Bearer mock-jwt-token' }),
      })
    );
  });

  it('sends correct Authorization header', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await deleteSession('ses_abc123', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer mock-jwt-token' }),
      })
    );
  });

  it('generates token for the given userId', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await deleteSession('ses_abc123', 'user_test_456');

    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('user_test_456', {
      audience: 'session-ingest',
      expiresIn: 60 * 60,
    });
  });

  it('throws and calls captureException on 500', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('something broke'),
    });

    await expect(deleteSession('ses_abc123', 'user_123')).rejects.toThrow(
      'Session ingest delete failed: 500 Internal Server Error - something broke'
    );

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'delete' },
        extra: { sessionId: 'ses_abc123', status: 500 },
      })
    );
  });

  it.each(['user_123', { token: 'uts-token' }])(
    'does not treat a worker 404 as confirmed deletion',
    async credential => {
      mockFetch.mockResolvedValue(
        Response.json({ success: false, error: 'session_not_found' }, { status: 404 })
      );
      await expect(deleteSession('ses_abc123', credential)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it.each([
    'workspace_requires_root_session',
    'workspace_deleting',
    'workspace_identity_conflict',
    'worktree_deleting',
  ])('maps an ingest 409 %s response to TRPC CONFLICT', async reason => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: reason }), {
        status: 409,
        statusText: 'Conflict',
      })
    );

    await expect(deleteSession('ses_abc123', 'user_123')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: reason,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('does not map an unknown ingest 409 reason to TRPC CONFLICT', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: 'session_deleted' }), {
        status: 409,
        statusText: 'Conflict',
      })
    );

    await expect(deleteSession('ses_abc123', 'user_123')).rejects.toThrow(
      'Session ingest delete failed: 409 Conflict - {"success":false,"error":"session_deleted"}'
    );
    expect(mockCaptureException).toHaveBeenCalled();
  });

  it('maps a repeated delete race to the retryable answer', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: 'session_delete_retry' }), {
        status: 409,
        statusText: 'Conflict',
      })
    );

    await expect(deleteSession('ses_abc123', 'user_123')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('uses a supplied scoped bearer without minting an internal token', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await deleteSession('ses_abc123', { token: 'uts-token' });

    expect(mockGenerateBoundedInternalServiceToken).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123',
      expect.objectContaining({
        method: 'DELETE',
        headers: expect.objectContaining({ Authorization: 'Bearer uts-token' }),
        redirect: 'error',
      })
    );
  });

  it('keeps a scoped refusal typed and never reads its body', async () => {
    const json = jest.fn();
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      body: null,
      json,
    });

    await expect(deleteSession('ses_abc123', { token: 'uts-token' })).rejects.toBeInstanceOf(
      SessionIngestAuthDeniedError
    );
    expect(json).not.toHaveBeenCalled();
    expect(mockGenerateBoundedInternalServiceToken).not.toHaveBeenCalled();
  });

  it('keeps a scoped 503 retryable with the worker Retry-After', async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 503, headers: { 'Retry-After': '7' } })
    );

    await expect(deleteSession('ses_abc123', { token: 'uts-token' })).rejects.toMatchObject({
      retryAfterSeconds: 7,
    });
  });

  it('encodes session ID in URL', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await deleteSession('ses_with spaces&special', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_with%20spaces%26special',
      expect.any(Object)
    );
  });
});

describe('shareSession', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  it.each([
    [{}, { duration: '7d', include_new_messages: false }],
    [
      { duration: 'forever', include_new_messages: true },
      { duration: 'forever', include_new_messages: true },
    ],
  ] as const)('sends validated share options %s', async (options, expected) => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: true, share_token: 'test-link' }))
    );
    await shareSession('ses_abc123', 'user_123', options);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: JSON.stringify(expected),
        headers: {
          Authorization: 'Bearer mock-jwt-token',
          'Content-Type': 'application/json',
        },
      })
    );
  });

  it('returns share_token on success, with a null public_id for an older worker', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, share_token: 'share.jwt.token' }),
    });

    const result = await shareSession('ses_abc123', 'user_123');

    expect(result).toEqual({ share_token: 'share.jwt.token', public_id: null });
  });

  it('returns the public_id the worker created', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          share_token: 'share.jwt.token',
          public_id: '33333333-3333-4333-8333-333333333333',
        }),
    });

    const result = await shareSession('ses_abc123', 'user_123');

    expect(result).toEqual({
      share_token: 'share.jwt.token',
      public_id: '33333333-3333-4333-8333-333333333333',
    });
  });

  it('calls POST on the correct URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, share_token: 'share.jwt.token' }),
    });

    await shareSession('ses_abc123', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/share',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('sends correct Authorization header', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, share_token: 'share.jwt.token' }),
    });

    await shareSession('ses_abc123', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: { Authorization: 'Bearer mock-jwt-token', 'Content-Type': 'application/json' },
      })
    );
  });

  it('generates token for the given userId', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, share_token: 'share.jwt.token' }),
    });

    await shareSession('ses_abc123', 'user_test_456');

    expect(mockGenerateBoundedInternalServiceToken).toHaveBeenCalledWith('user_test_456', {
      audience: 'session-ingest',
      expiresIn: 60 * 60,
    });
  });

  it('preserves a specific oversized-share error from the worker', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 413 }));
    await expect(shareSession('ses_abc123', 'user_123')).rejects.toBeInstanceOf(
      SessionShareTooLargeError
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('throws on 404', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    });

    await expect(shareSession('ses_nonexistent', 'user_123')).rejects.toThrow('Session not found');
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps a worker 503 retryable on the legacy credential without attaching the session', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('worker detail for ses_abc123', {
        status: 503,
        headers: { 'Retry-After': '9' },
      })
    );

    const error = await shareSession('ses_abc123', 'user_123').catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(9);
    expect(String((error as Error).message)).not.toContain('worker detail');
    expect(sessionIngestTrpcError('Failed to share session', error).code).toBe(
      'SERVICE_UNAVAILABLE'
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps a worker 503 retryable on the browser credential without attaching the session', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('worker detail for ses_abc123', {
        status: 503,
        headers: { 'Retry-After': '9' },
      })
    );

    const error = await shareSession('ses_abc123', { token: 'uts-token' }).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(9);
    expect(sessionIngestTrpcError('Failed to share session', error).code).toBe(
      'SERVICE_UNAVAILABLE'
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('throws and calls captureException on 500', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('something broke'),
    });

    await expect(shareSession('ses_abc123', 'user_123')).rejects.toThrow(
      'Session ingest share failed: 500 Internal Server Error - something broke'
    );

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'share' },
        extra: { sessionId: 'ses_abc123', status: 500 },
      })
    );
  });

  it('encodes session ID in URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, share_token: 'share.jwt.token' }),
    });

    await shareSession('ses_with spaces&special', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_with%20spaces%26special/share',
      expect.any(Object)
    );
  });
});

describe('unshareSession', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  it('resolves on success', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true }),
    });

    await expect(unshareSession('ses_abc123', 'user_123')).resolves.toBeUndefined();
  });

  it('calls POST on the worker unshare path', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true }),
    });

    await unshareSession('ses_abc123', 'user_123');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/unshare',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('throws on 404 without capturing', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    });

    await expect(unshareSession('ses_nonexistent', 'user_123')).rejects.toThrow(
      'Session not found'
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('throws and calls captureException on 500', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('something broke'),
    });

    await expect(unshareSession('ses_abc123', 'user_123')).rejects.toThrow(
      'Session ingest unshare failed: 500 Internal Server Error - something broke'
    );

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'unshare' },
        extra: { sessionId: 'ses_abc123', status: 500 },
      })
    );
  });

  it('keeps a worker 503 retryable on the legacy credential without attaching the session', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('worker detail for ses_abc123', {
        status: 503,
        headers: { 'Retry-After': '9' },
      })
    );

    const error = await unshareSession('ses_abc123', 'user_123').catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(9);
    expect(String((error as Error).message)).not.toContain('worker detail');
    expect(sessionIngestTrpcError('Failed to unshare session', error).code).toBe(
      'SERVICE_UNAVAILABLE'
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps a worker 503 retryable on the browser credential without attaching the session', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('worker detail for ses_abc123', {
        status: 503,
        headers: { 'Retry-After': '9' },
      })
    );

    const error = await unshareSession('ses_abc123', { token: 'uts-token' }).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(9);
    expect(sessionIngestTrpcError('Failed to unshare session', error).code).toBe(
      'SERVICE_UNAVAILABLE'
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});

describe('fetchSharedSessionMetadata', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
  });

  it('returns parsed metadata and avoids caching', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          title: 'Shared session',
          owner_name: 'Session owner',
        }),
    });

    await expect(fetchSharedSessionMetadata('share.jwt.token')).resolves.toEqual({
      title: 'Shared session',
      ownerName: 'Session owner',
      gitUrl: null,
      gitBranch: null,
      createdAt: null,
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/session/share.jwt.token/metadata',
      expect.objectContaining({ cache: 'no-store' })
    );
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

    await expect(fetchSharedSessionMetadata('share.jwt.token')).resolves.toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('throws on an operational response without capturing the token', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    await expect(fetchSharedSessionMetadata('secret.share.jwt.token')).rejects.toThrow(
      'Session ingest metadata failed: 500 Internal Server Error'
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'metadata' },
        extra: { status: 500 },
      })
    );
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('secret.share.jwt.token');
  });

  it('classifies a worker 503 as retryable unavailability without capturing it', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      headers: new Headers({ 'Retry-After': '9' }),
    });

    const error = await fetchSharedSessionMetadata('secret.share.jwt.token').catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(9);
    const trpcError = sessionIngestTrpcError('Failed to fetch shared session', error);
    expect(trpcError.code).toBe('SERVICE_UNAVAILABLE');
    expect(sessionIngestResponseHeaders([trpcError])).toEqual({ 'Retry-After': '9' });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('bounds reading the metadata body by the upstream budget', async () => {
    jest.useFakeTimers();
    try {
      const stalledStream = new ReadableStream({ start() {} });
      mockFetch.mockResolvedValueOnce(new Response(stalledStream, { status: 200 }));

      const pending = fetchSharedSessionMetadata('secret.share.jwt.token').catch(
        (error: unknown) => error
      );
      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      await expect(pending).resolves.toBeInstanceOf(ServiceFetchTimeoutError);
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('throws on a malformed successful response without capturing the token', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, title: 42, owner_name: null }),
    });

    await expect(fetchSharedSessionMetadata('secret.share.jwt.token')).rejects.toThrow(
      'Session ingest metadata response was malformed'
    );
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('secret.share.jwt.token');
  });

  it('rejects old public_id share responses after cutover', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, public_id: 'old-public-id' }),
    });

    await expect(shareSession('ses_abc123', 'user_123')).rejects.toThrow();
  });
});

describe('fetchSharedSessionSnapshot', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
  });

  it('returns the parsed snapshot and avoids caching', async () => {
    const snapshot = makeSnapshot([
      { role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ]);
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    await expect(fetchSharedSessionSnapshot('share.jwt.token')).resolves.toEqual(snapshot);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/session/share.jwt.token',
      expect.objectContaining({ cache: 'no-store' })
    );
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

    await expect(fetchSharedSessionSnapshot('share.jwt.token')).resolves.toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('throws on an operational response without capturing the token', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
    });

    await expect(fetchSharedSessionSnapshot('secret.share.jwt.token')).rejects.toThrow(
      'Session ingest snapshot failed: 503 Service Unavailable'
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'shared-snapshot' },
        extra: { status: 503 },
      })
    );
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('secret.share.jwt.token');
  });

  it('throws on a malformed successful response without capturing the token', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ messages: 'nope' }),
    });

    await expect(fetchSharedSessionSnapshot('secret.share.jwt.token')).rejects.toThrow(
      'Session ingest snapshot response was malformed'
    );
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('secret.share.jwt.token');
  });
});

describe('fetchSharedSessionWithMetadata', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
  });

  const metadata = {
    success: true,
    title: 'Fix the redirect',
    owner_name: 'Sam',
    git_url: 'https://github.com/kilo/cloud.git',
    git_branch: 'main',
    created_at: '2026-11-01T10:00:00.000Z',
  };

  const transcriptMessage = {
    info: {
      id: 'msg_1',
      sessionID: 'ses_test',
      role: 'user',
      time: { created: 1_700_000_000_000 },
      agent: 'build',
      model: { providerID: 'anthropic', modelID: 'claude' },
    },
    parts: [
      {
        id: 'prt_1',
        sessionID: 'ses_test',
        messageID: 'msg_1',
        type: 'text',
        text: 'hello',
      },
    ],
  };

  it('resolves metadata and snapshot with a single worker request', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          metadata,
          snapshot: {
            info: {},
            messages: [transcriptMessage, { info: { id: 'msg_2' }, parts: [] }],
          },
        }),
    });

    const shared = await fetchSharedSessionWithMetadata('share.jwt.token');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/session/share.jwt.token?include_metadata=1',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(shared).toEqual({
      metadata: {
        title: 'Fix the redirect',
        ownerName: 'Sam',
        gitUrl: 'https://github.com/kilo/cloud.git',
        gitBranch: 'main',
        createdAt: '2026-11-01T10:00:00.000Z',
      },
      snapshot: {
        info: {},
        messages: [transcriptMessage, { info: { id: 'msg_2' }, parts: [] }],
      },
      transcriptUnavailable: false,
    });
  });

  it('returns null when the token names no live share', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

    await expect(fetchSharedSessionWithMetadata('expired.jwt.token')).resolves.toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps metadata when the transcript is unavailable', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: () =>
        Promise.resolve({
          success: false,
          error: 'transcript_unavailable',
          reason: 'read_failed',
          metadata,
        }),
    });

    const shared = await fetchSharedSessionWithMetadata('share.jwt.token');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(shared?.metadata.ownerName).toBe('Sam');
    expect(shared?.snapshot).toBeNull();
    expect(shared?.transcriptUnavailable).toBe(true);
  });

  it('falls back to metadata and a raw snapshot from an older worker', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('include_metadata=1')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ info: {}, messages: [transcriptMessage] }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(metadata) });
    });

    const shared = await fetchSharedSessionWithMetadata('share.jwt.token');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(shared?.metadata.ownerName).toBe('Sam');
    expect(shared?.snapshot?.messages[0]?.info.id).toBe('msg_1');
  });

  it('reports a failed share lookup 503 without a second worker request', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: () => Promise.resolve({ success: false, error: 'share_lookup_unavailable' }),
    });

    await expect(fetchSharedSessionWithMetadata('secret.share.jwt.token')).rejects.toThrow(
      'Session ingest shared session failed: 503 Service Unavailable'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('secret.share.jwt.token');
  });

  it('falls back to metadata when the combined response fails mid-stream', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('include_metadata=1')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(metadata) });
    });

    const shared = await fetchSharedSessionWithMetadata('share.jwt.token');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(shared?.metadata.ownerName).toBe('Sam');
    expect(shared?.snapshot).toBeNull();
    expect(shared?.transcriptUnavailable).toBe(true);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('falls back for an older worker transcript-unavailable 503 without metadata', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('include_metadata=1')) {
        return Promise.resolve({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          json: () =>
            Promise.resolve({
              success: false,
              error: 'transcript_unavailable',
              reason: 'read_failed',
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(metadata) });
    });

    const shared = await fetchSharedSessionWithMetadata('share.jwt.token');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(shared?.metadata.ownerName).toBe('Sam');
    expect(shared?.snapshot).toBeNull();
    expect(shared?.transcriptUnavailable).toBe(true);
  });

  it('redacts the share token from captured errors', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    await expect(fetchSharedSessionWithMetadata('secret.share.jwt.token')).rejects.toThrow(
      'Session ingest shared session failed: 500 Internal Server Error'
    );
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('secret.share.jwt.token');
  });
});

describe('fetchSessionDiff', () => {
  it.each([
    { status: 401, errorType: SessionIngestAuthDeniedError },
    { status: 503, errorType: SessionIngestUnavailableError },
  ])('types a $status on the UTS arm without its body', async ({ status, errorType }) => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockFetch.mockResolvedValue(new Response('worker detail', { status }));

    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).rejects.toBeInstanceOf(
      errorType
    );
    expect(String(mockCaptureException.mock.calls[0]?.[0])).not.toContain('worker detail');
  });

  it('sends the UTS bearer and never forwards it through a redirect', async () => {
    mockFetch.mockReset();
    mockGenerateBoundedInternalServiceToken.mockClear();
    mockFetch.mockResolvedValue(new Response(null, { status: 404 }));

    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).resolves.toBeNull();

    expect(mockFetch).toHaveBeenCalledWith(
      'https://ingest.test.example.com/api/session/ses_abc123/diff',
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: 'Bearer uts-token' }),
      })
    );
    expect(mockGenerateBoundedInternalServiceToken).not.toHaveBeenCalled();
  });

  it('returns the parsed diff for a successful response envelope', async () => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    const diff = {
      kind: 'value',
      files: [{ file: 'src/a.ts', additions: 1, deletions: 0, patch: '@@' }],
    };
    mockFetch.mockResolvedValue(
      Response.json({ success: true, kiloSessionId: 'ses_abc123', diff })
    );

    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).resolves.toEqual(diff);
  });

  it('rejects a successful response envelope without the session identity', async () => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockFetch.mockResolvedValue(
      Response.json({ success: true, diff: { kind: 'value', files: [] } })
    );

    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).rejects.toThrow(
      'Session ingest diff returned an unexpected response'
    );
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('rejects a successful response envelope for a different session', async () => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockFetch.mockResolvedValue(
      Response.json({
        success: true,
        kiloSessionId: 'ses_other',
        diff: { kind: 'value', files: [] },
      })
    );

    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).rejects.toThrow(
      'Session ingest diff returned an unexpected response'
    );
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('returns missing for a permanently missing diff and null for a plain 404', async () => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockFetch
      .mockResolvedValueOnce(
        Response.json({ success: false, error: 'session_diff_missing' }, { status: 404 })
      )
      .mockResolvedValueOnce(
        Response.json({ success: false, error: 'session_not_found' }, { status: 404 })
      );

    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).resolves.toEqual({
      kind: 'missing',
    });
    await expect(fetchSessionDiff('ses_abc123', { token: 'uts-token' })).resolves.toBeNull();
  });

  it('propagates ServiceFetchTimeoutError when reading a 404 body stalls', async () => {
    jest.useFakeTimers();
    try {
      mockFetch.mockReset();
      mockCaptureException.mockReset();
      const stalledStream = new ReadableStream({
        start() {},
      });
      mockFetch.mockResolvedValueOnce(new Response(stalledStream, { status: 404 }));

      const pending = fetchSessionDiff('ses_abc123', { token: 'uts-token' }).catch(
        (error: unknown) => error
      );
      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      await expect(pending).resolves.toBeInstanceOf(ServiceFetchTimeoutError);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('fetchSharedSession', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    invalidateSharedSessionCache();
  });

  const metadata = {
    success: true,
    title: 'Fix the redirect',
    owner_name: 'Sam',
    git_url: 'https://github.com/kilo/cloud.git',
    git_branch: 'main',
    created_at: '2026-11-01T10:00:00.000Z',
  };

  const transcriptMessage = {
    info: {
      id: 'msg_1',
      sessionID: 'ses_test',
      role: 'user',
      time: { created: 1_700_000_000_000 },
      agent: 'build',
      model: { providerID: 'anthropic', modelID: 'claude' },
    },
    parts: [
      {
        id: 'prt_1',
        sessionID: 'ses_test',
        messageID: 'msg_1',
        type: 'text',
        text: 'hello',
      },
    ],
  };

  function transcriptMessages(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      info: {
        id: `msg_${index}`,
        sessionID: 'ses_test',
        role: 'user',
        time: { created: 1_700_000_000_000 + index * 1000 },
        agent: 'build',
        model: { providerID: 'anthropic', modelID: 'claude' },
      },
      parts: [
        {
          id: `prt_${index}`,
          sessionID: 'ses_test',
          messageID: `msg_${index}`,
          type: 'text',
          text: `message ${index}`,
        },
      ],
    }));
  }

  function fullSharedSessionResponse(messages: unknown[]) {
    return {
      ok: true,
      status: 200,
      json: () => Promise.resolve({ metadata, snapshot: { info: {}, messages } }),
    };
  }

  function unavailableSharedSessionResponse() {
    return {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: () =>
        Promise.resolve({
          success: false,
          error: 'transcript_unavailable',
          reason: 'read_failed',
          metadata,
        }),
    };
  }

  function mockSharedSessionResponse(messages: unknown[]) {
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/metadata')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(metadata),
        });
      }
      return Promise.resolve(fullSharedSessionResponse(messages));
    });
  }

  it('keeps a stored part that omits its id by normalizing it at the snapshot boundary', async () => {
    const idlessPart = {
      sessionID: 'ses_test',
      messageID: 'msg_1',
      type: 'text',
      text: 'hello from an id-less part',
    };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          metadata,
          snapshot: {
            info: {},
            messages: [{ ...transcriptMessage, parts: [idlessPart] }],
          },
        }),
    });

    const shared = await fetchSharedSession('share.jwt.token');

    expect(shared?.messages).toHaveLength(1);
    expect(shared?.messages[0]?.parts).toEqual([{ ...idlessPart, id: 'prt_snapshot_0_0' }]);
  });

  it('returns the metadata and the renderable transcript from one request', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          metadata,
          snapshot: {
            info: {},
            messages: [transcriptMessage, { info: { id: 'msg_2' }, parts: [] }],
          },
        }),
    });

    const shared = await fetchSharedSession('share.jwt.token');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(shared?.metadata).toEqual({
      title: 'Fix the redirect',
      ownerName: 'Sam',
      gitUrl: 'https://github.com/kilo/cloud.git',
      gitBranch: 'main',
      createdAt: '2026-11-01T10:00:00.000Z',
    });
    expect(shared?.transcriptUnavailable).toBe(false);
    expect(shared?.messages.map(message => message.info.id)).toEqual(['msg_1']);
    // Calls without options stay on the full-transcript contract.
    expect(shared?.nextCursor).toBeNull();
    expect(shared?.hasMore).toBe(false);
  });

  it('replaces a private worktree directory everywhere in the public transcript', async () => {
    const directory = '/workspace/worktrees/worktree_12345678-1234-4234-9234-123456789abc';
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          metadata,
          snapshot: {
            info: { directory },
            messages: [
              {
                ...transcriptMessage,
                parts: [{ ...transcriptMessage.parts[0], text: `edited ${directory}/src/a.ts` }],
              },
            ],
          },
        }),
    });

    const shared = await fetchSharedSession('share.jwt.token');

    expect(JSON.stringify(shared?.messages)).not.toContain('worktrees');
    expect(JSON.stringify(shared?.messages)).toContain('/src/a.ts');
  });

  it('replaces a private non-worktree Cloud Agent session directory in public transcripts', async () => {
    const orgId = '33c8c114-791f-463c-9f7f-fe74b284cfcf';
    const userId = `bot-code-review-${orgId}`;
    const sessionId = 'agent_420ae020-e3c4-4e67-878b-66672c3d997e';
    const directory = `/workspace/${orgId}/${userId}/sessions/${sessionId}`;
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          metadata,
          snapshot: {
            info: { id: 'ses_1' },
            messages: [
              {
                info: {
                  ...transcriptMessage.info,
                  role: 'assistant',
                  parentID: 'msg_0',
                  modelID: 'test-model',
                  providerID: 'test-provider',
                  mode: 'code',
                  path: { cwd: directory, root: directory },
                  cost: 0,
                  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts: [{ ...transcriptMessage.parts[0], text: `edited ${directory}/src/a.ts` }],
              },
            ],
          },
        }),
    });

    const shared = await fetchSharedSession('share.jwt.token');

    const serialized = JSON.stringify(shared?.messages);
    expect(serialized).not.toContain(orgId);
    expect(serialized).not.toContain(userId);
    expect(serialized).not.toContain(sessionId);
    expect(serialized).toContain('/cloud-agent/workspace/src/a.ts');
  });

  it('returns null when the token names no live share', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

    await expect(fetchSharedSession('expired.jwt.token')).resolves.toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps the session and flags the transcript when the snapshot read fails', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: () =>
        Promise.resolve({
          success: false,
          error: 'transcript_unavailable',
          reason: 'read_failed',
          metadata,
        }),
    });

    const shared = await fetchSharedSession('share.jwt.token');

    expect(shared?.metadata.ownerName).toBe('Sam');
    expect(shared?.messages).toEqual([]);
    expect(shared?.transcriptUnavailable).toBe(true);
    expect(shared?.nextCursor).toBeNull();
    expect(shared?.hasMore).toBe(false);
  });

  it('walks backwards through chronological pages from the cached transcript', async () => {
    mockSharedSessionResponse(transcriptMessages(5));

    const first = await fetchSharedSession('share.jwt.token', { limit: 2 });
    expect(first?.messages.map(message => message.info.id)).toEqual(['msg_3', 'msg_4']);
    expect(first?.nextCursor).toBe('msg_3');
    expect(first?.hasMore).toBe(true);
    expect(first?.olderMessageCount).toBe(3);
    expect(first?.transcriptUnavailable).toBe(false);

    const second = await fetchSharedSession('share.jwt.token', {
      cursor: first?.nextCursor ?? undefined,
      limit: 2,
    });
    expect(second?.messages.map(message => message.info.id)).toEqual(['msg_1', 'msg_2']);
    expect(second?.nextCursor).toBe('msg_1');
    expect(second?.hasMore).toBe(true);
    expect(second?.olderMessageCount).toBe(1);

    const third = await fetchSharedSession('share.jwt.token', {
      cursor: second?.nextCursor ?? undefined,
      limit: 2,
    });
    expect(third?.messages.map(message => message.info.id)).toEqual(['msg_0']);
    expect(third?.nextCursor).toBeNull();
    expect(third?.hasMore).toBe(false);
    expect(third?.olderMessageCount).toBe(0);

    // Page reads reuse the cached full transcript without mutating it, while
    // every read still re-validates the capability with the worker.
    const full = await fetchSharedSession('share.jwt.token');
    expect(full?.messages.map(message => message.info.id)).toEqual([
      'msg_0',
      'msg_1',
      'msg_2',
      'msg_3',
      'msg_4',
    ]);
    expect(full?.olderMessageCount).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(mockFetch.mock.calls[0]?.[0]).toContain('include_metadata=1');
    for (const call of mockFetch.mock.calls.slice(1)) {
      expect(call[0]).toContain('/session/share.jwt.token/metadata');
    }
  });

  it('clamps limit to the supported page bounds and defaults to 50 when paginating', async () => {
    mockSharedSessionResponse(transcriptMessages(201));

    const smallest = await fetchSharedSession('share.jwt.token', { limit: 0 });
    expect(smallest?.messages.map(message => message.info.id)).toEqual(['msg_200']);
    expect(smallest?.nextCursor).toBe('msg_200');

    const largest = await fetchSharedSession('share.jwt.token', { limit: 10_000 });
    expect(largest?.messages).toHaveLength(200);
    expect(largest?.messages[0]?.info.id).toBe('msg_1');
    expect(largest?.messages.at(-1)?.info.id).toBe('msg_200');
    expect(largest?.nextCursor).toBe('msg_1');

    const defaulted = await fetchSharedSession('share.jwt.token', { cursor: 'msg_200' });
    expect(defaulted?.messages).toHaveLength(50);
    expect(defaulted?.messages[0]?.info.id).toBe('msg_150');
    expect(defaulted?.messages.at(-1)?.info.id).toBe('msg_199');
  });

  it('does not cache an unavailable transcript so Retry re-reads the snapshot', async () => {
    mockFetch
      .mockResolvedValueOnce(unavailableSharedSessionResponse())
      .mockResolvedValueOnce(fullSharedSessionResponse(transcriptMessages(1)));

    const first = await fetchSharedSession('share.jwt.token');
    expect(first?.transcriptUnavailable).toBe(true);
    expect(first?.messages).toEqual([]);

    const second = await fetchSharedSession('share.jwt.token');
    expect(second?.transcriptUnavailable).toBe(false);
    expect(second?.messages.map(message => message.info.id)).toEqual(['msg_0']);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const call of mockFetch.mock.calls) {
      expect(call[0]).toContain('include_metadata=1');
    }
  });

  it('fails closed with retryable unavailability when a warm revalidation is unavailable', async () => {
    mockFetch
      .mockResolvedValueOnce(fullSharedSessionResponse(transcriptMessages(1)))
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        headers: new Headers({ 'Retry-After': '9' }),
      });

    await expect(fetchSharedSession('share.jwt.token')).resolves.toMatchObject({
      transcriptUnavailable: false,
    });

    const error = await fetchSharedSession('share.jwt.token').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(9);
    expect(mockFetch.mock.calls[1]?.[0]).toContain('/session/share.jwt.token/metadata');
    expect(mockCaptureException).not.toHaveBeenCalled();

    // A transient revalidation failure does not evict the cached transcript, so
    // the warm read serves it again once the worker recovers.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(metadata),
    });
    const recovered = await fetchSharedSession('share.jwt.token');
    expect(recovered?.transcriptUnavailable).toBe(false);
    expect(recovered?.messages.map(message => message.info.id)).toEqual(['msg_0']);
  });

  it('revalidates the capability on a cache hit and drops a revoked transcript', async () => {
    mockFetch
      .mockResolvedValueOnce(fullSharedSessionResponse(transcriptMessages(3)))
      .mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' });

    const first = await fetchSharedSession('share.jwt.token', { limit: 2 });
    expect(first?.messages.map(message => message.info.id)).toEqual(['msg_1', 'msg_2']);

    await expect(
      fetchSharedSession('share.jwt.token', { cursor: 'msg_1', limit: 2 })
    ).resolves.toBeNull();
    expect(mockFetch.mock.calls[1]?.[0]).toContain('/session/share.jwt.token/metadata');

    // The revoked entry was evicted, so the next read returns to the snapshot
    // endpoint instead of the metadata check.
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' });
    await expect(fetchSharedSession('share.jwt.token')).resolves.toBeNull();
    expect(mockFetch.mock.calls[2]?.[0]).toContain('include_metadata=1');
  });

  it('does not cache a transcript larger than the per-entry byte budget', async () => {
    const messages = transcriptMessages(1);
    messages[0]!.parts[0]!.text = 'x'.repeat(SHARED_SESSION_CACHE_MAX_ENTRY_BYTES + 1);
    mockSharedSessionResponse(messages);

    const first = await fetchSharedSession('share.jwt.token', { limit: 50 });
    expect(first?.messages).toHaveLength(1);
    const second = await fetchSharedSession('share.jwt.token', { limit: 50 });
    expect(second?.messages).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1]?.[0]).toContain('include_metadata=1');
  });

  it('evicts the oldest transcript once the total byte budget is exceeded', async () => {
    const messages = transcriptMessages(1);
    messages[0]!.parts[0]!.text = 'x'.repeat(Math.floor(SHARED_SESSION_CACHE_MAX_BYTES / 5) + 1024);
    mockSharedSessionResponse(messages);
    const tokens = ['share_0', 'share_1', 'share_2', 'share_3', 'share_4'];
    for (const token of tokens) {
      await fetchSharedSession(token, { limit: 50 });
    }
    expect(mockFetch).toHaveBeenCalledTimes(5);

    await fetchSharedSession('share_0', { limit: 50 });
    expect(mockFetch).toHaveBeenCalledTimes(6);
    expect(mockFetch.mock.calls[5]?.[0]).toContain('include_metadata=1');
    await fetchSharedSession('share_4', { limit: 50 });
    expect(mockFetch).toHaveBeenCalledTimes(7);
    expect(mockFetch.mock.calls[6]?.[0]).toContain('/metadata');
  });

  it('expires cached transcripts after the TTL', async () => {
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      mockSharedSessionResponse(transcriptMessages(1));

      await fetchSharedSession('share.jwt.token');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      now += SHARED_SESSION_CACHE_TTL_MS;
      await fetchSharedSession('share.jwt.token');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[1]?.[0]).toContain('include_metadata=1');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('invalidates a cached transcript by token or for the whole cache', async () => {
    mockSharedSessionResponse(transcriptMessages(1));

    await fetchSharedSession('share.jwt.token');
    invalidateSharedSessionCache('share.jwt.token');
    await fetchSharedSession('share.jwt.token');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    invalidateSharedSessionCache();
    await fetchSharedSession('share.jwt.token');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('evicts the least recently used transcript past the cache bound', async () => {
    mockSharedSessionResponse([]);

    for (let index = 0; index < SHARED_SESSION_CACHE_MAX_ENTRIES; index++) {
      await fetchSharedSession(`share_${index}`);
    }
    expect(mockFetch).toHaveBeenCalledTimes(SHARED_SESSION_CACHE_MAX_ENTRIES);

    // Refresh the first entry so the second becomes the least recently used.
    await fetchSharedSession('share_0');
    expect(mockFetch).toHaveBeenCalledTimes(SHARED_SESSION_CACHE_MAX_ENTRIES + 1);
    expect(mockFetch.mock.calls.at(-1)?.[0]).toContain('/metadata');

    await fetchSharedSession('share_next');
    expect(mockFetch).toHaveBeenCalledTimes(SHARED_SESSION_CACHE_MAX_ENTRIES + 2);
    expect(mockFetch.mock.calls.at(-1)?.[0]).toContain('include_metadata=1');

    await fetchSharedSession('share_0');
    expect(mockFetch).toHaveBeenCalledTimes(SHARED_SESSION_CACHE_MAX_ENTRIES + 3);
    expect(mockFetch.mock.calls.at(-1)?.[0]).toContain('/metadata');
    await fetchSharedSession('share_1');
    expect(mockFetch).toHaveBeenCalledTimes(SHARED_SESSION_CACHE_MAX_ENTRIES + 4);
    expect(mockFetch.mock.calls.at(-1)?.[0]).toContain('include_metadata=1');
  });
});

describe('fetchSessionMessages', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  const fakeUser = { id: 'user_123' } as Parameters<typeof fetchSessionMessages>[1];

  it('returns messages array from snapshot', async () => {
    const snapshot = makeSnapshot([
      { role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ]);

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    const result = await fetchSessionMessages('ses_abc123', fakeUser);
    expect(result).toEqual(snapshot.messages);
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

    const result = await fetchSessionMessages('ses_abc123', fakeUser);
    expect(result).toBeNull();
  });
});

describe('fetchSessionMessagesPage', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  const validSessionId = 'ses_12345678901234567890123456';
  const storedMessage = {
    info: {
      id: 'msg_user_01',
      sessionID: validSessionId,
      role: 'user',
      time: { created: 1761000000100 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    },
    parts: [
      {
        id: 'prt_user_01',
        sessionID: validSessionId,
        messageID: 'msg_user_01',
        type: 'text',
        text: 'hello',
      },
    ],
  };

  it('returns the bounded page and the opaque next cursor', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          kiloSessionId: validSessionId,
          history: {
            messages: [storedMessage],
            nextCursor: 'opaque-cursor',
            omittedItemCount: 0,
          },
        }),
    });

    const result = await fetchSessionMessagesPage(validSessionId, 'user_123', {
      limit: 50,
    });
    expect(result).toEqual({
      kiloSessionId: validSessionId,
      history: {
        messages: [storedMessage],
        nextCursor: 'opaque-cursor',
        omittedItemCount: 0,
      },
    });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(
      `https://ingest.test.example.com/api/session/${validSessionId}/messages?limit=50`
    );
    expect(init.headers.Authorization).toBe('Bearer mock-jwt-token');
  });

  it('returns a page whose assistant error names are ContentFilterError or not yet listed', async () => {
    const assistantMessage = (id: string, error: unknown) => ({
      info: {
        id,
        sessionID: validSessionId,
        role: 'assistant',
        time: { created: 1761000000100, completed: 1761000000200 },
        parentID: 'msg_user_01',
        modelID: 'claude',
        providerID: 'anthropic',
        mode: 'code',
        agent: 'build',
        path: { cwd: '/', root: '/' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        error,
      },
      parts: [],
    });
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          kiloSessionId: validSessionId,
          history: {
            messages: [
              assistantMessage('msg_asst_01', {
                name: 'ContentFilterError',
                data: { message: 'blocked by policy' },
              }),
              assistantMessage('msg_asst_02', {
                name: 'FutureQuotaError',
                data: { message: 'quota hit' },
              }),
            ],
            nextCursor: null,
            omittedItemCount: 0,
          },
        }),
    });

    const result = await fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 });

    expect(result?.history).toMatchObject({
      messages: [
        {
          info: {
            error: { name: 'ContentFilterError', data: { message: 'blocked by policy' } },
          },
        },
        {
          info: {
            error: {
              name: 'UnknownError',
              data: { message: 'quota hit', originalName: 'FutureQuotaError' },
            },
          },
        },
      ],
      omittedItemCount: 0,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('forwards a continuation cursor in the query string', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          kiloSessionId: validSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        }),
    });

    await fetchSessionMessagesPage(validSessionId, 'user_123', {
      limit: 25,
      before: 'opaque-cursor',
    });

    const [url] = mockFetch.mock.calls[0];
    expect(url).toBe(
      `https://ingest.test.example.com/api/session/${validSessionId}/messages?limit=25&before=opaque-cursor`
    );
  });

  it('maps two exhausted connects to the typed retryable timeout', async () => {
    const connectFailure = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    });
    mockFetch.mockRejectedValue(connectFailure);

    const error = await fetchSessionMessagesPage(validSessionId, 'user_123', {
      limit: 50,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(error).toMatchObject({ stage: 'fetch_headers' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(sessionIngestTrpcError('Failed', error).code).toBe('SERVICE_UNAVAILABLE');
  });

  it('records completion for a valid page after a replay', async () => {
    const connectFailure = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    });
    mockFetch.mockRejectedValueOnce(connectFailure).mockResolvedValueOnce(
      Response.json({
        success: true,
        kiloSessionId: validSessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      })
    );
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const result = await fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 });
      expect(result?.history).toEqual({ messages: [], nextCursor: null, omittedItemCount: 0 });
      const procedure = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .filter(
          (line): line is Record<string, unknown> =>
            line?.type === 'worker_connect_retry' && line.event === 'procedure'
        );
      expect(procedure).toEqual([expect.objectContaining({ outcome: 'completed' })]);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { kind: 'retryable_failure', phase: 'page_parts' },
    { kind: 'too_large', maximumBytes: 8 * 1024 * 1024, phase: 'message_scan' },
    { kind: 'invalid_data' },
  ])('records one procedure error for a $kind history after a replay', async history => {
    const connectFailure = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    });
    mockFetch
      .mockRejectedValueOnce(connectFailure)
      .mockResolvedValueOnce(
        Response.json({ success: true, kiloSessionId: validSessionId, history })
      );
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const result = await fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 });
      expect(result?.history).toEqual(history);
      const procedure = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .filter(
          (line): line is Record<string, unknown> =>
            line?.type === 'worker_connect_retry' && line.event === 'procedure'
        );
      expect(procedure).toEqual([
        expect.objectContaining({
          destination: 'session-ingest',
          procedure: 'session_messages_page',
          outcome: 'error',
          errorKind: 'history',
          failureKind: history.kind,
        }),
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('counts a transcript refusal on the replay as an error, not a completion', async () => {
    const connectFailure = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    });
    mockFetch
      .mockRejectedValueOnce(connectFailure)
      .mockResolvedValueOnce(new Response('not found', { status: 404 }));
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(
        fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 })
      ).resolves.toBeNull();

      const lines = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .filter((line): line is Record<string, unknown> => line?.type === 'worker_connect_retry');
      const procedure = lines.filter(line => line.event === 'procedure');
      expect(procedure).toEqual([
        expect.objectContaining({
          destination: 'session-ingest',
          procedure: 'session_messages_page',
          outcome: 'error',
          errorKind: 'transport',
          statusClass: '4xx',
        }),
      ]);
      expect(lines).not.toContainEqual(expect.objectContaining({ outcome: 'completed' }));
    } finally {
      log.mockRestore();
    }
  });

  it('records a stalled response body after a replay as an expiry, not a recovery', async () => {
    const connectFailure = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    });
    const encoder = new TextEncoder();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(encoder.encode('{"success":'));
      },
    });
    mockFetch
      .mockRejectedValueOnce(connectFailure)
      .mockResolvedValueOnce(new Response(stream, { status: 200 }));
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const error = await fetchSessionMessagesPage(validSessionId, 'user_123', {
        limit: 50,
        budgetMs: 900,
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ServiceFetchTimeoutError);
      expect(error).toMatchObject({ stage: 'response_body' });
      const lines = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .filter((line): line is Record<string, unknown> => line?.type === 'worker_connect_retry');
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'transport', outcome: 'response', statusClass: '2xx' })
      );
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'procedure', outcome: 'expiry' })
      );
      expect(JSON.stringify(lines)).not.toContain('recovered');
    } finally {
      log.mockRestore();
    }
  }, 5_000);

  it('preserves retryable_failure, too_large, and invalid_data outcomes from the worker', async () => {
    for (const history of [
      { kind: 'retryable_failure', phase: 'page_parts' },
      { kind: 'too_large', maximumBytes: 8 * 1024 * 1024, phase: 'message_scan' },
      { kind: 'invalid_data' },
    ]) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, kiloSessionId: validSessionId, history }),
      });
      const result = await fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 10 });
      expect(result).toEqual({ kiloSessionId: validSessionId, history });
    }
  });

  it('returns null history for an empty page and treats missing history as null', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          kiloSessionId: validSessionId,
          history: null,
        }),
    });
    await expect(
      fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 })
    ).resolves.toEqual({ kiloSessionId: validSessionId, history: null });
  });

  it('returns null when the worker reports session_not_found', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      json: () => Promise.resolve({ success: false, error: 'session_not_found' }),
    });

    await expect(
      fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 })
    ).resolves.toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('throws and calls captureException on non-404 worker errors', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('boom'),
    });

    await expect(
      fetchSessionMessagesPage(validSessionId, 'user_123', { limit: 50 })
    ).rejects.toThrow(/Session ingest messages page failed/);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'messagesPage' },
      })
    );
  });

  it('encodes the session ID and uses the configured worker URL', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          success: true,
          kiloSessionId: validSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        }),
    });

    await fetchSessionMessagesPage('ses_with spaces', 'user_123', { limit: 50 });
    const [url] = mockFetch.mock.calls[0];
    expect(url).toBe(
      'https://ingest.test.example.com/api/session/ses_with%20spaces/messages?limit=50'
    );
  });
});

describe('UTS worker answers', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  it('keeps a worker 401 as a typed auth denial and never reads its body', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('invalid token detail', { status: 401, statusText: 'Unauthorized' })
    );

    const error = await fetchSessionMessagesPage('ses_abc123', { token: 'uts-token' }, {}).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(SessionIngestAuthDeniedError);
    expect(String((error as Error).message)).not.toContain('invalid token detail');
    expect(sessionIngestTrpcError('Failed to fetch session messages page', error).code).toBe(
      'UNAUTHORIZED'
    );
  });

  it('keeps a worker 503 retryable and keeps its Retry-After', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('worker detail', { status: 503, headers: { 'Retry-After': '7' } })
    );

    const error = await fetchSessionSnapshot('ses_abc123', { token: 'uts-token' }).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(7);
    expect(String((error as Error).message)).not.toContain('worker detail');
    const trpcError = sessionIngestTrpcError('Failed to fetch session messages', error);
    expect(trpcError.code).toBe('SERVICE_UNAVAILABLE');
    expect(sessionIngestResponseHeaders([trpcError])).toEqual({ 'Retry-After': '7' });
  });

  it('drops an absent Retry-After instead of inventing one', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));

    const error = await fetchSessionSnapshot('ses_abc123', { token: 'uts-token' }).catch(
      (cause: unknown) => cause
    );

    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBeNull();
    expect(sessionIngestResponseHeaders([sessionIngestTrpcError('Failed', error)])).toEqual({});
  });

  it('keeps the messages page 503 out of the error tracker', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('worker detail', { status: 503, headers: { 'Retry-After': '7' } })
    );

    const error = await fetchSessionMessagesPage('ses_abc123', { token: 'uts-token' }, {}).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(SessionIngestUnavailableError);
    expect((error as SessionIngestUnavailableError).retryAfterSeconds).toBe(7);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('keeps reporting a 503 from an endpoint that does not expect it', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(fetchSessionSnapshot('ses_abc123', { token: 'uts-token' })).rejects.toBeInstanceOf(
      SessionIngestUnavailableError
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(SessionIngestUnavailableError),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'export' },
      })
    );
  });

  it('still reports a refused authorization on the messages page', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));

    await expect(
      fetchSessionMessagesPage('ses_abc123', { token: 'uts-token' }, {})
    ).rejects.toBeInstanceOf(SessionIngestAuthDeniedError);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(SessionIngestAuthDeniedError),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'messagesPage' },
      })
    );
  });

  it('still reports an unexpected worker answer on the messages page', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));

    await expect(
      fetchSessionMessagesPage('ses_abc123', { token: 'uts-token' }, {})
    ).rejects.toThrow(/Session ingest messages page failed/);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'messagesPage' },
      })
    );
  });

  it('forwards the Retry-After of a typed interactive-credential answer', () => {
    const rateLimited = new SessionIngestCredentialUnavailableError('mint', 'rate_limited', 34);
    expect(sessionIngestResponseHeaders([rateLimited])).toEqual({ 'Retry-After': '34' });

    // The issuer's ambiguous 503 keeps its retry hint even though it reports.
    const issuerUnavailable = new SessionIngestCredentialUnavailableError(
      'mint',
      'unavailable',
      60
    );
    expect(sessionIngestResponseHeaders([issuerUnavailable])).toEqual({ 'Retry-After': '60' });

    expect(
      sessionIngestResponseHeaders([
        new SessionIngestCredentialUnavailableError('browser_authority', 'authority_unavailable'),
      ])
    ).toEqual({});
  });
});

describe('bounded upstream budget', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('rejects a never-answering upstream inside the budget, before the client deadline', async () => {
    // The same mock-fetch idiom as bounded-service-fetch.test.ts: a fetch
    // stand-in that never settles.
    mockFetch.mockImplementation(() => new Promise<Response>(() => {}));

    const outcome = fetchSessionSnapshot('ses_abc123', 'user_123').then(
      () => null,
      (error: unknown) => error
    );

    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);

    const error = await outcome;
    // The module's existing failure shape: a thrown upstream error that its
    // router maps to the existing retryable INTERNAL_SERVER_ERROR, never a new
    // non-retryable outcome.
    expect(error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(error).toBeInstanceOf(Error);
    // The budget is strictly under the app's deadline, so the call settles as a
    // retryable upstream failure instead of a client-side deadline.
    expect(CONTROL_PLANE_UPSTREAM_BUDGET_MS).toBeLessThan(CONTROL_PLANE_DEADLINE_MS);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('leaves a settling upstream unaffected', async () => {
    const snapshot = makeSnapshot([{ role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }]);
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(snapshot),
    });

    await expect(fetchSessionSnapshot('ses_abc123', 'user_123')).resolves.toEqual(snapshot);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // The budget timer is disarmed once the call has settled.
    expect(jest.getTimerCount()).toBe(0);
  });

  it('bounds the page fetch by what is left of the caller deadline', async () => {
    mockFetch.mockImplementation(() => new Promise<Response>(() => {}));

    const outcome = fetchSessionMessagesPage('ses_abc123', 'user_123', { budgetMs: 2_000 }).then(
      () => null,
      (error: unknown) => error
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(await outcome).toBeInstanceOf(ServiceFetchTimeoutError);
  });

  it.each([200, 502])('bounds a %i page response body by the remaining budget', async status => {
    const stalled = new ReadableStream<Uint8Array>({ start() {} }, { highWaterMark: 0 });
    mockFetch.mockResolvedValueOnce(new Response(stalled, { status }));

    const outcome = fetchSessionMessagesPage('ses_abc123', 'user_123', { budgetMs: 2_000 }).then(
      () => null,
      (error: unknown) => error
    );

    await jest.advanceTimersByTimeAsync(2_000);

    const error = await outcome;
    expect(error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect((error as ServiceFetchTimeoutError).stage).toBe('response_body');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('logs the same delete attempt digest as the Worker without exposing the header', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const attempts: { id: string | null; signal: AbortSignal | null | undefined }[] = [];
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      attempts.push({
        id: new Headers(init.headers).get(SESSION_DELETE_ATTEMPT_ID_HEADER),
        signal: init.signal,
      });
      return new Promise<Response>(() => {});
    });

    const outcomes = [
      deleteSession('ses_abc123', { token: 'uts-token' }),
      deleteSession('ses_abc123', { token: 'uts-token' }),
      deleteSession('ses_abc123', 'user_123', {
        personalCloudSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      }),
    ].map(promise => promise.catch((error: unknown) => error));
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);

    expect(await Promise.all(outcomes)).toEqual([
      expect.any(ServiceFetchTimeoutError),
      expect.any(ServiceFetchTimeoutError),
      expect.any(ServiceFetchTimeoutError),
    ]);
    expect(attempts).toHaveLength(3);
    expect(new Set(attempts.map(attempt => attempt.id)).size).toBe(3);
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(3);
    for (const attempt of attempts) {
      expect(attempt.id).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
      );
      expect(attempt.signal?.aborted).toBe(true);
      expect(lines.join('\n')).not.toContain(attempt.id);
    }
    expect(lines.map(line => JSON.parse(line))).toEqual(
      expect.arrayContaining(
        attempts.map(({ id }, index) => ({
          type: 'session_ingest_timeout',
          route:
            index === 2 ? '/api/session/:sessionId/managed-personal' : '/api/session/:sessionId',
          stage: 'fetch_headers',
          budget: 'control_plane_upstream',
          durationMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS,
          outcome: 'timeout',
          deleteAttemptKey: createHash('sha256')
            .update(`x-kilo-session-delete-attempt-id:${id}`)
            .digest('hex'),
        }))
      )
    );
  });

  it('shares one upstream budget across a sequential metadata fallback', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('include_metadata=1')) {
        return new Promise(resolve => {
          setTimeout(() => {
            resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ info: {}, messages: [] }),
            } as Response);
          }, 5_000);
        });
      }
      return new Promise<Response>(() => {});
    });

    const outcome = fetchSharedSessionWithMetadata('share.jwt.token').then(
      () => null,
      (error: unknown) => error
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(5_000);
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 5_000 - 1);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);

    expect(await outcome).toBeInstanceOf(ServiceFetchTimeoutError);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([200, 503])(
    'bounds a %i shared-session response body by the remaining budget',
    async status => {
      const stalled = new ReadableStream<Uint8Array>({ start() {} }, { highWaterMark: 0 });
      mockFetch.mockResolvedValueOnce(new Response(stalled, { status }));

      const outcome = fetchSharedSessionWithMetadata('share.jwt.token').then(
        () => null,
        (error: unknown) => error
      );
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });

      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);

      const error = await outcome;
      expect(error).toBeInstanceOf(ServiceFetchTimeoutError);
      expect((error as ServiceFetchTimeoutError).stage).toBe('response_body');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it('bounds signing a page credential before starting the fetch', async () => {
    mockGenerateBoundedInternalServiceToken.mockImplementationOnce(() => new Promise(() => {}));
    const outcome = fetchSessionMessagesPage('ses_abc123', 'user_123', { budgetMs: 2_000 }).catch(
      (error: unknown) => error
    );

    await jest.advanceTimersByTimeAsync(2_000);

    expect(await outcome).toMatchObject({ name: 'ServiceFetchTimeoutError', stage: 'credential' });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// `SESSION_INGEST_WORKER_URL` is concatenated as-is at every call site
// (`config.server.ts:479` returns the env value unchanged), so a configured
// trailing slash or path prefix shifts the route marker. The redaction must not
// fail open and emit the raw dynamic segment in those shapes.
describe('redacted route label', () => {
  const configServer = jest.requireMock('@kilocode/web-shared/lib/config.server') as {
    SESSION_INGEST_WORKER_URL: string;
  };
  const defaultWorkerUrl = 'https://ingest.test.example.com';

  beforeEach(() => {
    jest.useFakeTimers();
    mockFetch.mockReset();
    mockCaptureException.mockReset();
    mockGenerateBoundedInternalServiceToken.mockReset().mockResolvedValue('mock-jwt-token');
    configServer.SESSION_INGEST_WORKER_URL = defaultWorkerUrl;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    configServer.SESSION_INGEST_WORKER_URL = defaultWorkerUrl;
  });

  function logLineForTimedOutRequest(): Promise<string> {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockFetch.mockImplementation(() => new Promise<Response>(() => {}));

    const outcome = fetchSessionSnapshot('ses_secret_id', 'user_123').catch(
      (error: unknown) => error
    );

    return jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS).then(async () => {
      await outcome;
      expect(log).toHaveBeenCalledTimes(1);
      return String(log.mock.calls[0]?.[0]);
    });
  }

  it('redacts the session id when the worker URL has a trailing slash', async () => {
    configServer.SESSION_INGEST_WORKER_URL = `${defaultWorkerUrl}/`;

    const line = await logLineForTimedOutRequest();

    expect(JSON.parse(line).route).toBe('/api/session/:sessionId/export');
    expect(line).not.toContain('ses_secret_id');
  });

  it('redacts the session id when the worker URL has a path prefix', async () => {
    configServer.SESSION_INGEST_WORKER_URL = `${defaultWorkerUrl}/prefix`;

    const line = await logLineForTimedOutRequest();

    // The label is the allow-listed route, never the configured base path.
    expect(JSON.parse(line).route).toBe('/api/session/:sessionId/export');
    expect(line).not.toContain('ses_secret_id');
    expect(line).not.toContain('/prefix');
  });

  it('redacts the share token when the worker URL has a path prefix', async () => {
    configServer.SESSION_INGEST_WORKER_URL = `${defaultWorkerUrl}/prefix`;
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockFetch.mockImplementation(() => new Promise<Response>(() => {}));

    const outcome = fetchSharedSessionSnapshot('secret.share.jwt.token').catch(
      (error: unknown) => error
    );
    await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    await outcome;

    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line).route).toBe('/session/:shareToken');
    expect(line).not.toContain('secret.share.jwt.token');
    expect(line).not.toContain('/prefix');
  });
});
