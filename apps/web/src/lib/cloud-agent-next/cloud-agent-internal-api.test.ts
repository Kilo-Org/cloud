import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

// These mocks must use the global `jest` (not the one imported from
// `@jest/globals`): the transform hoists `jest.mock` above the imports only
// when it resolves to the global, and the module under test reads both values
// at load time.
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) =>
    name === 'CLOUD_AGENT_NEXT_API_URL' ? 'http://cloud-agent-next' : (process.env[name] ?? ''),
}));

// The jest setup file loads these shared modules before this test file runs, and
// a later `jest.mock` does not replace an already-loaded instance. Drop the
// registry so the module under test reads the mocked values.
jest.resetModules();

import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { ServiceFetchTimeoutError } from '../bounded-service-fetch';
import {
  closeCloudAgentOrgStreams,
  readCloudAgentWidgetApprovalKey,
  readCloudAgentWidgetApprovalKeys,
} from './cloud-agent-internal-api';

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('closeCloudAgentOrgStreams', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('POSTs to the close endpoint with the internal key header and body', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await closeCloudAgentOrgStreams('usr_1', 'org_1');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://cloud-agent-next/internal/streams/close',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-secret',
        },
        body: JSON.stringify({ userId: 'usr_1', organizationId: 'org_1' }),
      })
    );
  });

  it('throws when the close endpoint returns a non-OK response', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockResolvedValue(
        new Response('boom', { status: 500, statusText: 'Internal Server Error' })
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(closeCloudAgentOrgStreams('usr_1', 'org_1')).rejects.toThrow(
      'Cloud Agent stream close failed: 500 Internal Server Error - boom'
    );
  });
});

describe('readCloudAgentWidgetApprovalKey', () => {
  const originalFetch = global.fetch;
  const input = {
    userId: 'usr_1',
    organizationId: null,
    kiloSessionId: 'ses_0123456789abcdefghijklmnop',
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
  };

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  function respond(response: Response) {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockResolvedValue(response);
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it('POSTs the exact owned scope with the internal key and returns the binding and command', async () => {
    const key = 'b'.repeat(64);
    const fetchMock = respond(
      new Response(JSON.stringify({ approvalKey: key, command: 'pnpm test' }))
    );

    await expect(readCloudAgentWidgetApprovalKey(input)).resolves.toEqual({
      approvalKey: key,
      command: 'pnpm test',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://cloud-agent-next/internal/widgets/approval-key',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-api-key': 'test-secret' },
        body: JSON.stringify(input),
      })
    );
  });

  it('reads a newer Worker answer without a command as no command', async () => {
    const key = 'b'.repeat(64);
    respond(new Response(JSON.stringify({ approvalKey: key })));

    await expect(readCloudAgentWidgetApprovalKey(input)).resolves.toEqual({
      approvalKey: key,
      command: null,
    });
  });

  it('rejects a response that is not a lowercase SHA-256 binding', async () => {
    respond(new Response(JSON.stringify({ approvalKey: 'per_raw_permission' })));
    await expect(readCloudAgentWidgetApprovalKey(input)).rejects.toThrow();
  });

  it('throws on a refused read without echoing the body', async () => {
    respond(new Response('Session access denied ses_private', { status: 403 }));
    await expect(readCloudAgentWidgetApprovalKey(input)).rejects.toThrow(
      /^Cloud Agent widget approval key failed: 403$/
    );
  });

  it('bounds a body the Worker stalls after its headers inside the widget budget', async () => {
    jest.useFakeTimers();
    const cancel = jest.fn(async () => undefined);
    let bursts = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        bursts += 1;
        if (bursts === 1) {
          controller.enqueue(encoder.encode('{"approvalKey":'));
        }
      },
      cancel,
    });
    respond(new Response(stream, { status: 200 }));

    const outcome = readCloudAgentWidgetApprovalKey(input).catch((error: unknown) => error);

    let settledEarly = false;
    void outcome.then(() => {
      settledEarly = true;
    });

    await jest.advanceTimersByTimeAsync(1_499);
    expect(settledEarly).toBe(false);
    expect(cancel).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);

    const error = await outcome;
    expect(error).toBeInstanceOf(ServiceFetchTimeoutError);
    expect((error as ServiceFetchTimeoutError).totalBudgetMs).toBe(1_500);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('cancels the unread body of a refused answer', async () => {
    const cancel = jest.fn(async () => undefined);
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // A denied answer's body is never read, so nothing is enqueued.
      },
      cancel,
    });
    respond(new Response(stream, { status: 403 }));

    await expect(readCloudAgentWidgetApprovalKey(input)).rejects.toThrow(
      /^Cloud Agent widget approval key failed: 403$/
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('lets the caller signal win over a stalled body read', async () => {
    jest.useFakeTimers();
    const cancel = jest.fn(async () => undefined);
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // Headers arrived, the body never completes.
      },
      cancel,
    });
    respond(new Response(stream, { status: 200 }));

    const caller = new AbortController();
    const callerReason = new Error('request went away');
    const outcome = readCloudAgentWidgetApprovalKey(input, caller.signal).catch(
      (error: unknown) => error
    );

    await jest.advanceTimersByTimeAsync(100);
    caller.abort(callerReason);

    const error = await outcome;
    expect(error).toBe(callerReason);
    expect(error).not.toBeInstanceOf(ServiceFetchTimeoutError);
    expect(jest.getTimerCount()).toBe(0);
  });

  describe('with the web app read installed', () => {
    afterEach(() => {
      globalThis.__kilocodeServerSecretRead = undefined;
    });

    it('sends the installed secret under the same deadline', async () => {
      const fetchMock = respond(new Response(JSON.stringify({ approvalKey: 'b'.repeat(64) })));
      installServerSecretRead(async () => 'sts-delivered-secret');

      await readCloudAgentWidgetApprovalKey(input);

      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
        'content-type': 'application/json',
        'x-internal-api-key': 'sts-delivered-secret',
      });
    });

    it('lets the caller abort end a pending secret read and never sends afterwards', async () => {
      const fetchMock = respond(new Response(JSON.stringify({ approvalKey: 'b'.repeat(64) })));
      const secret = Promise.withResolvers<string>();
      installServerSecretRead(() => secret.promise);
      const caller = new AbortController();
      const callerReason = new Error('request went away');

      const outcome = readCloudAgentWidgetApprovalKey(input, caller.signal).catch(
        (error: unknown) => error
      );
      caller.abort(callerReason);

      expect(await outcome).toBe(callerReason);
      secret.resolve('late-secret');
      await new Promise(resolve => setImmediate(resolve));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('ends a secret read that outlasts the widget budget without a request', async () => {
      const fetchMock = respond(new Response(JSON.stringify({ approvalKey: 'b'.repeat(64) })));
      installServerSecretRead(() => new Promise<string>(() => undefined));

      const error = await readCloudAgentWidgetApprovalKey(input).catch((cause: unknown) => cause);

      expect((error as Error).name).toBe('TimeoutError');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe('readCloudAgentWidgetApprovalKeys', () => {
  const originalFetch = global.fetch;
  const sessions = [
    {
      kiloSessionId: 'ses_0123456789abcdefghijklmnop',
      cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    },
    {
      kiloSessionId: 'ses_abcdefghijklmnop0123456789',
      cloudAgentSessionId: 'workspace_abcdef12-1234-4234-9234-123456789abc',
    },
  ];
  const input = { userId: 'usr_1', organizationId: null, sessions };
  const key = 'b'.repeat(64);

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  function respond(response: Response) {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockResolvedValue(response);
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it('POSTs every exact owned session once and preserves the answer order', async () => {
    const fetchMock = respond(
      new Response(
        JSON.stringify({
          approvals: [{ approvalKey: key, command: 'one' }, { approvalKey: 'c'.repeat(64) }],
        })
      )
    );

    await expect(readCloudAgentWidgetApprovalKeys(input)).resolves.toEqual([
      { approvalKey: key, command: 'one' },
      { approvalKey: 'c'.repeat(64), command: null },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://cloud-agent-next/internal/widgets/approval-keys',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-api-key': 'test-secret' },
        body: JSON.stringify(input),
      })
    );
  });

  it('falls back to single-session requests when the Worker lacks the batch route', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementation(async (url, init) => {
        if (String(url).endsWith('/internal/widgets/approval-keys')) {
          return new Response('not found', { status: 404 });
        }
        const body = JSON.parse(String(init?.body)) as { kiloSessionId: string };
        return new Response(
          JSON.stringify({
            approvalKey: key,
            command: body.kiloSessionId === sessions[0]?.kiloSessionId ? 'one' : 'two',
          })
        );
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(readCloudAgentWidgetApprovalKeys(input)).resolves.toEqual([
      { approvalKey: key, command: 'one' },
      { approvalKey: key, command: 'two' },
    ]);
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'http://cloud-agent-next/internal/widgets/approval-keys',
      'http://cloud-agent-next/internal/widgets/approval-key',
      'http://cloud-agent-next/internal/widgets/approval-key',
    ]);
    expect(fetchMock.mock.calls.slice(1).map(call => JSON.parse(String(call[1]?.body)))).toEqual([
      { userId: 'usr_1', organizationId: null, ...sessions[0] },
      { userId: 'usr_1', organizationId: null, ...sessions[1] },
    ]);
  });

  it('throws on a non-404 refusal without falling back', async () => {
    const fetchMock = respond(new Response('Session access denied', { status: 403 }));
    await expect(readCloudAgentWidgetApprovalKeys(input)).rejects.toThrow(
      /^Cloud Agent widget approval keys failed: 403$/
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an answer whose size does not match the request', async () => {
    respond(new Response(JSON.stringify({ approvals: [{ approvalKey: key, command: null }] })));
    await expect(readCloudAgentWidgetApprovalKeys(input)).rejects.toThrow(
      'Cloud Agent widget approval keys response size mismatch'
    );
  });

  it('chunks more than 200 sessions into capped Worker requests', async () => {
    const manySessions = Array.from({ length: 201 }, (_, index) => ({
      kiloSessionId: `ses_${String(index).padStart(24, '0')}`,
      cloudAgentSessionId: `workspace_${String(index).padStart(8, '0')}`,
    }));
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          sessions: { kiloSessionId: string }[];
        };
        return new Response(
          JSON.stringify({
            approvals: body.sessions.map(session => ({
              approvalKey: key,
              command: session.kiloSessionId,
            })),
          })
        );
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const approvals = await readCloudAgentWidgetApprovalKeys({
      userId: 'usr_1',
      organizationId: null,
      sessions: manySessions,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sent = fetchMock.mock.calls.map(call => {
      const body = JSON.parse(String(call[1]?.body)) as {
        sessions: { kiloSessionId: string }[];
      };
      return body.sessions.length;
    });
    expect(sent).toEqual([200, 1]);
    expect(approvals).toHaveLength(201);
    expect(approvals.map(approval => approval.command)).toEqual(
      manySessions.map(session => session.kiloSessionId)
    );
  });

  it('keeps the identities of a chunk that succeeded', async () => {
    const manySessions = Array.from({ length: 201 }, (_, index) => ({
      kiloSessionId: `ses_${String(index).padStart(24, '0')}`,
      cloudAgentSessionId: `workspace_${String(index).padStart(8, '0')}`,
    }));
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockResolvedValueOnce(new Response('Session access denied', { status: 403 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ approvals: [{ approvalKey: key, command: 'last' }] }))
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    const approvals = await readCloudAgentWidgetApprovalKeys({
      userId: 'usr_1',
      organizationId: null,
      sessions: manySessions,
    });

    expect(approvals).toHaveLength(201);
    expect(approvals.slice(0, 200)).toEqual(
      Array.from({ length: 200 }, () => ({ approvalKey: null, command: null }))
    );
    expect(approvals[200]).toEqual({ approvalKey: key, command: 'last' });
  });

  it('bounds concurrent single-session requests when the batch route is missing', async () => {
    const manySessions = Array.from({ length: 9 }, (_, index) => ({
      kiloSessionId: `ses_${String(index).padStart(24, '0')}`,
      cloudAgentSessionId: `workspace_${String(index).padStart(8, '0')}`,
    }));
    const held = Array.from({ length: 8 }, () => Promise.withResolvers<Response>());
    const singleBodies: { kiloSessionId: string }[] = [];
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementation(async (url, init) => {
        if (String(url).endsWith('/internal/widgets/approval-keys')) {
          return new Response('not found', { status: 404 });
        }
        const body = JSON.parse(String(init?.body)) as { kiloSessionId: string };
        const index = singleBodies.length;
        singleBodies.push(body);
        if (index < held.length) return held[index]!.promise;
        return new Response(JSON.stringify({ approvalKey: key, command: body.kiloSessionId }));
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const resultPromise = readCloudAgentWidgetApprovalKeys({
      userId: 'usr_1',
      organizationId: null,
      sessions: manySessions,
    });
    for (let tick = 0; tick < 10 && singleBodies.length < 8; tick += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(singleBodies).toHaveLength(8);
    for (const item of held) {
      item.resolve(new Response(JSON.stringify({ approvalKey: key, command: 'wave one' })));
    }
    const approvals = await resultPromise;

    expect(singleBodies).toHaveLength(9);
    expect(approvals).toHaveLength(9);
    expect(approvals[8]).toEqual({
      approvalKey: key,
      command: manySessions[8]!.kiloSessionId,
    });
  });

  it('mints the fallback credential once for the whole batch', async () => {
    let reads = 0;
    installServerSecretRead(async () => {
      reads += 1;
      return 'sts-delivered-secret';
    });
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementation(async (url, init) => {
        expect(init?.headers).toMatchObject({ 'x-internal-api-key': 'sts-delivered-secret' });
        if (String(url).endsWith('/internal/widgets/approval-keys')) {
          return new Response('not found', { status: 404 });
        }
        return new Response(JSON.stringify({ approvalKey: key, command: null }));
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    try {
      await expect(readCloudAgentWidgetApprovalKeys(input)).resolves.toEqual([
        { approvalKey: key, command: null },
        { approvalKey: key, command: null },
      ]);
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
    expect(reads).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the batch deadline across the 404 fallback', async () => {
    jest.useFakeTimers();
    let fallbackSignal: AbortSignal | undefined;
    const fetchMock = jest
      .fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
      .mockImplementation((url, init) => {
        if (String(url).endsWith('/internal/widgets/approval-keys')) {
          return new Promise(resolve => {
            setTimeout(() => resolve(new Response('not found', { status: 404 })), 1_000);
          });
        }
        fallbackSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const outcome = readCloudAgentWidgetApprovalKeys({
      userId: 'usr_1',
      organizationId: null,
      sessions: [sessions[0]!],
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(1_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(fallbackSignal).toBeDefined();
    expect(fallbackSignal?.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(499);
    expect(fallbackSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(fallbackSignal?.aborted).toBe(true);
    const error = await outcome;
    expect((error as { name?: string }).name).toBe('TimeoutError');
  });
});
