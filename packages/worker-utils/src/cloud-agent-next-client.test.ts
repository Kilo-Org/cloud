import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS,
  createCloudAgentNextFetchClient,
  CloudAgentNextBillingError,
  CloudAgentNextError,
  isCloudAgentNextBillingErrorBody,
} from './cloud-agent-next-client.js';
import type { CloudAgentPrepareSessionInput } from './cloud-agent-next-client.js';

const BASE_URL = 'https://cloud-agent-next.test';

function mockFetch(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(typeof body === 'string' ? JSON.parse(body) : body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CloudAgentNextFetchClient getEgressAudit', () => {
  const input = { cloudAgentSessionId: 'workspace_test', cursor: 6, limit: 10 };
  const audit = {
    records: [
      {
        id: 7,
        requestId: '12345678-1234-4234-9234-123456789abc',
        allocationRef: 'allocation:1',
        timestamp: '2026-10-15T12:00:00.000Z',
        method: 'CONNECT',
        scope: 'connection',
        hostname: 'example.com',
        protocol: 'https:',
        port: 443,
        decision: 'denied',
      },
    ],
    nextCursor: 7,
  };

  it.each([audit, { records: [], nextCursor: null }])(
    'retrieves and validates an audit page with a GET query',
    async output => {
      const fetchMock = mockFetch(200, { result: { data: output } });
      vi.stubGlobal('fetch', fetchMock);
      const headers = { Authorization: 'Bearer token' };
      await expect(
        createCloudAgentNextFetchClient(BASE_URL).getEgressAudit(headers, input)
      ).resolves.toEqual(output);
      const expectedUrl = new URL(`${BASE_URL}/trpc/getEgressAudit`);
      expectedUrl.searchParams.set('input', JSON.stringify(input));
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expectedUrl.toString(), {
        method: 'GET',
        headers,
        signal: expect.any(AbortSignal),
        redirect: 'manual',
      });
    }
  );

  it.each([null, {}, { result: null }, { result: {} }, { result: { data: null } }])(
    'rejects a malformed tRPC response envelope: %j',
    async envelope => {
      vi.stubGlobal('fetch', mockFetch(200, envelope));
      await expect(
        createCloudAgentNextFetchClient(BASE_URL).getEgressAudit({}, input)
      ).rejects.toThrow();
    }
  );

  it.each([
    { records: [] },
    { records: [], nextCursor: 0 },
    { records: [{ ...audit.records[0], decision: 'unknown' }], nextCursor: null },
    { records: [{ ...audit.records[0], scope: 'unknown' }], nextCursor: null },
    { records: [{ ...audit.records[0], port: 65536 }], nextCursor: null },
    { records: Array.from({ length: 101 }, () => audit.records[0]), nextCursor: null },
  ])('rejects invalid audit page data: %j', async output => {
    vi.stubGlobal('fetch', mockFetch(200, { result: { data: output } }));
    await expect(
      createCloudAgentNextFetchClient(BASE_URL).getEgressAudit({}, input)
    ).rejects.toThrow();
  });

  it('strips private fields from the response', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(200, {
        result: {
          data: {
            ...audit,
            sandboxId: 'private-sandbox',
            records: audit.records.map(record => ({ ...record, headers: { secret: 'private' } })),
          },
        },
      })
    );
    await expect(
      createCloudAgentNextFetchClient(BASE_URL).getEgressAudit({}, input)
    ).resolves.toEqual(audit);
  });

  it.each([401, 403, 412, 503])(
    'preserves HTTP %s failures and procedure metadata',
    async status => {
      vi.stubGlobal('fetch', mockFetch(status, 'Audit unavailable'));
      await expect(
        createCloudAgentNextFetchClient(BASE_URL).getEgressAudit({}, input)
      ).rejects.toMatchObject({
        name: 'CloudAgentNextError',
        procedure: 'getEgressAudit',
        status,
        body: 'Audit unavailable',
      });
    }
  );
});

describe('CloudAgentNextFetchClient transport', () => {
  it('never follows a redirect on the HTTP transport, so STS headers stay on the receiver', async () => {
    const fetchMock = mockFetch(200, {
      result: { data: { cloudAgentSessionId: 'workspace_test', kiloSessionId: 'ses_test' } },
    });
    vi.stubGlobal('fetch', fetchMock);

    await createCloudAgentNextFetchClient(BASE_URL).prepareSession(
      { Authorization: 'Bearer token' },
      { prompt: 'hello', mode: 'code', model: 'test-model' }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/trpc/prepareSession`,
      expect.objectContaining({ redirect: 'manual' })
    );
  });
});

function stalledFetch() {
  return vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  );
}

const PREPARE_INPUT: CloudAgentPrepareSessionInput = {
  prompt: 'hello',
  mode: 'code',
  model: 'test-model',
};

describe('CloudAgentNextFetchClient request deadlines and cancellation', () => {
  it('aborts a stalled request with TimeoutError once the bounded deadline elapses', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = stalledFetch();
      vi.stubGlobal('fetch', fetchMock);
      const client = createCloudAgentNextFetchClient(BASE_URL, undefined, { timeoutMs: 500 });

      const pending = client.prepareSession({}, PREPARE_INPUT);
      const assertion = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(500);
      await assertion;

      expect(fetchMock).toHaveBeenCalledWith(
        `${BASE_URL}/trpc/prepareSession`,
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels an in-flight request when the caller signal aborts', async () => {
    vi.stubGlobal('fetch', stalledFetch());
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const client = createCloudAgentNextFetchClient(BASE_URL);

    const pending = client.prepareSession({}, PREPARE_INPUT, {
      signal: controller.signal,
      timeoutMs: 60_000,
    });
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it('rejects immediately without hanging when the caller signal is already aborted', async () => {
    vi.stubGlobal('fetch', stalledFetch());
    const controller = new AbortController();
    const reason = new Error('already aborted');
    controller.abort(reason);
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.prepareSession({}, PREPARE_INPUT, { signal: controller.signal })
    ).rejects.toBe(reason);
  });
});

describe('CloudAgentNextFetchClient prepareSession', () => {
  it.each([
    {},
    { egressMode: 'unrestricted' as const },
    { egressMode: 'allowlist' as const },
    { egressMode: 'allowlist' as const, egressAllowlist: [] },
    { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'] },
    { egressAudit: false },
    { egressMode: 'unrestricted' as const, egressAudit: false },
    { egressMode: 'allowlist' as const, egressAudit: true },
    { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'], egressAudit: true },
  ])('posts an API-only egress policy unchanged: %j', async policy => {
    const fetchMock = mockFetch(200, {
      result: { data: { cloudAgentSessionId: 'workspace_test', kiloSessionId: 'ses_test' } },
    });
    vi.stubGlobal('fetch', fetchMock);
    const input: CloudAgentPrepareSessionInput = {
      prompt: 'hello',
      mode: 'code',
      model: 'test-model',
      ...policy,
    };
    await createCloudAgentNextFetchClient(BASE_URL).prepareSession({}, input);
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/trpc/prepareSession`,
      expect.objectContaining({ body: JSON.stringify(input) })
    );
  });
  it('posts the complete managed Bitbucket code-review context', async () => {
    const fetchMock = mockFetch(200, {
      result: {
        data: { cloudAgentSessionId: 'agent_123', kiloSessionId: 'ses_123' },
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createCloudAgentNextFetchClient(BASE_URL);
    const input: CloudAgentPrepareSessionInput = {
      prompt: 'Review this pull request',
      mode: 'code',
      model: 'test-model',
      gitUrl: 'https://bitbucket.org/acme/repo.git',
      platform: 'bitbucket',
      kilocodeOrganizationId: '123e4567-e89b-12d3-a456-426614174099',
      bitbucketWorkspaceUuid: 'a07d5c40-2d2d-4e79-a812-6a47824a77d6',
      bitbucketWorkspaceSlug: 'acme',
      bitbucketRepositoryUuid: '38a47a32-cb87-4a9f-b75d-7224774bba77',
      bitbucketRepositorySlug: 'repo',
      bitbucketIntegrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      bitbucketPullRequestId: 42,
      bitbucketExpectedHeadSha: '0123456789abcdef0123456789abcdef01234567',
    };

    await client.prepareSession({}, input);

    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/trpc/prepareSession`,
      expect.objectContaining({ body: JSON.stringify(input) })
    );
  });

  it('accepts optional worktreeId and replayed in the response', async () => {
    const data = {
      cloudAgentSessionId: 'agent_123',
      kiloSessionId: 'ses_123',
      worktreeId: 'worktree_00000000-0000-4000-8000-000000000001',
      replayed: true,
    };
    vi.stubGlobal('fetch', mockFetch(200, { result: { data } }));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.prepareSession({}, { prompt: 'hello', mode: 'code', model: 'test-model' })
    ).resolves.toEqual(data);
  });

  it.each([
    { cloudAgentSessionId: 'agent_123' },
    { kiloSessionId: 'ses_123' },
    { cloudAgentSessionId: 'agent_123', kiloSessionId: 'ses_123', worktreeId: 'bad-id' },
    { cloudAgentSessionId: 'agent_123', kiloSessionId: 'ses_123', replayed: 'yes' },
  ])('rejects an invalid prepareSession response shape: %j', async data => {
    vi.stubGlobal('fetch', mockFetch(200, { result: { data } }));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.prepareSession({}, { prompt: 'hello', mode: 'code', model: 'test-model' })
    ).rejects.toThrow('Unexpected prepareSession response shape');
  });
});

describe('CloudAgentNextFetchClient initiateFromPreparedSession', () => {
  it('accepts a response without optional status', async () => {
    vi.stubGlobal('fetch', mockFetch(200, { result: { data: { executionId: 'exec_123' } } }));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.initiateFromPreparedSession({}, { cloudAgentSessionId: 'agent_123' })
    ).resolves.toEqual({ executionId: 'exec_123' });
  });

  it('rejects a response missing executionId', async () => {
    vi.stubGlobal('fetch', mockFetch(200, { result: { data: { status: 'running' } } }));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.initiateFromPreparedSession({}, { cloudAgentSessionId: 'agent_123' })
    ).rejects.toThrow('Unexpected initiateFromKilocodeSessionV2 response shape');
  });
});

describe('CloudAgentNextFetchClient billing error detection', () => {
  it('recognizes every exported billing body pattern', () => {
    for (const pattern of CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS) {
      expect(isCloudAgentNextBillingErrorBody(`Prefix ${pattern.toUpperCase()} suffix`)).toBe(true);
    }
  });

  it('throws CloudAgentNextBillingError on 402 status', async () => {
    vi.stubGlobal('fetch', mockFetch(402, 'Payment Required'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.prepareSession(
        {},
        {
          prompt: 'test',
          mode: 'code',
          model: 'test-model',
        }
      )
    ).rejects.toThrow(CloudAgentNextBillingError);
  });

  it('throws CloudAgentNextBillingError when body contains "Insufficient credits"', async () => {
    vi.stubGlobal('fetch', mockFetch(400, 'Insufficient credits: $1 minimum required'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.prepareSession(
        {},
        {
          prompt: 'test',
          mode: 'code',
          model: 'test-model',
        }
      )
    ).rejects.toThrow(CloudAgentNextBillingError);
  });

  it('throws CloudAgentNextBillingError when body contains "paid model"', async () => {
    vi.stubGlobal('fetch', mockFetch(403, 'This is a paid model, add credits to continue'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.initiateFromPreparedSession({}, { cloudAgentSessionId: 'agent_123' })
    ).rejects.toThrow(CloudAgentNextBillingError);
  });

  it('throws CloudAgentNextBillingError when body contains "Credits Required"', async () => {
    vi.stubGlobal('fetch', mockFetch(402, 'Credits Required'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.sendMessageV2(
        {},
        {
          cloudAgentSessionId: 'agent_123',
          prompt: 'review',
          mode: 'code',
          model: 'test',
        }
      )
    ).rejects.toThrow(CloudAgentNextBillingError);
  });

  it('sets terminalReason to "billing" on billing errors', async () => {
    vi.stubGlobal('fetch', mockFetch(402, 'Payment Required'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    try {
      await client.prepareSession(
        {},
        {
          prompt: 'test',
          mode: 'code',
          model: 'test-model',
        }
      );
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CloudAgentNextBillingError);
      const billingError = error as CloudAgentNextBillingError;
      expect(billingError.terminalReason).toBe('billing');
      expect(billingError.procedure).toBe('prepareSession');
      expect(billingError.status).toBe(402);
    }
  });

  it('throws generic CloudAgentNextError for non-billing failures', async () => {
    vi.stubGlobal('fetch', mockFetch(500, 'Internal Server Error'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.prepareSession(
        {},
        {
          prompt: 'test',
          mode: 'code',
          model: 'test-model',
        }
      )
    ).rejects.toThrow(CloudAgentNextError);

    await expect(
      client.prepareSession(
        {},
        {
          prompt: 'test',
          mode: 'code',
          model: 'test-model',
        }
      )
    ).rejects.not.toThrow(CloudAgentNextBillingError);
  });

  it('preserves procedure metadata on generic errors', async () => {
    vi.stubGlobal('fetch', mockFetch(500, 'Internal Server Error'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    try {
      await client.prepareSession(
        {},
        {
          prompt: 'test',
          mode: 'code',
          model: 'test-model',
        }
      );
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CloudAgentNextError);
      const cloudAgentError = error as CloudAgentNextError;
      expect(cloudAgentError.procedure).toBe('prepareSession');
      expect(cloudAgentError.status).toBe(500);
      expect(cloudAgentError.body).toBe('Internal Server Error');
    }
  });

  it('throws generic CloudAgentNextError for 404', async () => {
    vi.stubGlobal('fetch', mockFetch(404, 'Not found'));
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(
      client.sendMessageV2(
        {},
        {
          cloudAgentSessionId: 'agent_123',
          prompt: 'test',
          mode: 'code',
          model: 'test',
        }
      )
    ).rejects.toThrow(CloudAgentNextError);

    await expect(
      client.sendMessageV2(
        {},
        {
          cloudAgentSessionId: 'agent_123',
          prompt: 'test',
          mode: 'code',
          model: 'test',
        }
      )
    ).rejects.not.toThrow(CloudAgentNextBillingError);
  });
});

describe('CloudAgentNextFetchClient internal session updates', () => {
  it('posts only callback routing data for a continued session', async () => {
    const fetchMock = mockFetch(200, { result: { data: { success: true } } });
    vi.stubGlobal('fetch', fetchMock);
    const client = createCloudAgentNextFetchClient(BASE_URL);
    const callbackTarget = { url: 'https://example.test/callback' };

    await client.updateSession(
      { Authorization: 'Bearer token' },
      { cloudAgentSessionId: 'agent_123', callbackTarget }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/trpc/updateSession`,
      expect.objectContaining({
        body: JSON.stringify({ cloudAgentSessionId: 'agent_123', callbackTarget }),
      })
    );
  });
});

describe('CloudAgentNextFetchClient getSessionHealth', () => {
  it('posts to getSessionHealth and parses a healthy response', async () => {
    const fetchMock = mockFetch(200, {
      result: {
        data: {
          cloudAgentSessionId: 'agent_123',
          sandboxId: 'ses-abc123',
          sandboxStatus: 'healthy',
          executionHealth: 'none',
        },
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createCloudAgentNextFetchClient(BASE_URL);

    const result = await client.getSessionHealth(
      { Authorization: 'Bearer token' },
      { cloudAgentSessionId: 'agent_123' }
    );

    expect(result).toEqual({
      cloudAgentSessionId: 'agent_123',
      sandboxId: 'ses-abc123',
      sandboxStatus: 'healthy',
      executionHealth: 'none',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/trpc/getSessionHealth`,
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token',
        },
        body: JSON.stringify({ cloudAgentSessionId: 'agent_123' }),
      })
    );
  });

  it('rejects malformed health responses', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(200, {
        result: {
          data: {
            cloudAgentSessionId: 'agent_123',
            sandboxStatus: 'on-fire',
            executionHealth: 'none',
          },
        },
      })
    );
    const client = createCloudAgentNextFetchClient(BASE_URL);

    await expect(client.getSessionHealth({}, { cloudAgentSessionId: 'agent_123' })).rejects.toThrow(
      'Unexpected getSessionHealth response shape'
    );
  });
});

describe('CloudAgentNextFetchClient legacy execution responses', () => {
  it('parses initiateFromPreparedSession response with executionId as messageId alias', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(200, {
        result: {
          data: {
            cloudAgentSessionId: 'agent_123',
            status: 'started',
            streamUrl: '/stream?cloudAgentSessionId=agent_123',
            messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            executionId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            delivery: 'queued',
          },
        },
      })
    );
    const client = createCloudAgentNextFetchClient(BASE_URL);

    const result = await client.initiateFromPreparedSession(
      {},
      { cloudAgentSessionId: 'agent_123' }
    );

    expect(result.executionId).toBe('msg_018f1e2d3c4bAbCdEfGhIjKlMn');
  });

  it('parses sendMessageV2 response with executionId as messageId alias', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(200, {
        result: {
          data: {
            cloudAgentSessionId: 'agent_123',
            status: 'started',
            streamUrl: '/stream?cloudAgentSessionId=agent_123',
            messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            executionId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            delivery: 'sent',
          },
        },
      })
    );
    const client = createCloudAgentNextFetchClient(BASE_URL);

    const result = await client.sendMessageV2(
      {},
      {
        cloudAgentSessionId: 'agent_123',
        prompt: 'follow up',
        mode: 'code',
        model: 'test-model',
      }
    );

    expect(result.executionId).toBe('msg_018f1e2d3c4bAbCdEfGhIjKlMn');
  });
});
