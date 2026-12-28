import { sessionSyncTenantSchema as canonicalSessionSyncTenantSchema } from '@kilocode/session-ingest-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sessionSyncTenantSchema } from './session-sync-internal-contract';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalClientConfig,
} from './session-sync-internal-client';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

const ORIGIN = 'https://session-sync.example';

function client(
  response: Response | (() => Response),
  config: Partial<SessionSyncInternalClientConfig> = {}
) {
  const fetch = vi.fn(async () => (typeof response === 'function' ? response() : response));
  return {
    fetch,
    api: createSessionSyncInternalClient({
      origin: `${ORIGIN}/`,
      token: 'service-token',
      fetch: fetch as unknown as typeof fetch,
      ...config,
    }),
  };
}

const principal = { userID: 'user-1', tenant: { type: 'user' as const, id: 'user-1' } };

const binding = {
  sessionID: 'ses_1',
  tenant: principal.tenant,
  creatorID: 'user-1',
  producerEpoch: 1,
  hostedAllocationID: 'alloc-1',
  sourceID: null,
  retentionPolicy: 'hosted_explicit',
  cloudAgentSessionId: null,
  createdOnPlatform: null,
  title: null,
  deleted: false,
  deletedAt: null,
};

const summary = {
  sessionID: 'ses_1',
  tenant: principal.tenant,
  title: 'Title',
  status: null,
  statusUpdatedAt: null,
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 3,
  cloudAgentSessionId: null,
  createdOnPlatform: null,
};

describe('Session Sync internal client', () => {
  it('precreates with the token, contract body and trailing-slash-free path', async () => {
    const { fetch, api } = client(
      Response.json({ created: true, adopted: false, session: binding })
    );
    await expect(
      api.precreateHostedSession('ses_1', {
        version: 1,
        principal,
        allocationID: 'alloc-1',
      })
    ).resolves.toMatchObject({ ok: true, value: { created: true } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${ORIGIN}/internal/sessions/ses_1/precreate`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer service-token');
    expect(init.body).toBe(JSON.stringify({ version: 1, principal, allocationID: 'alloc-1' }));
  });

  it('maps each lifecycle route to its method and path', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        calls.push({ url, method: init?.method ?? 'GET' });
        if (url.endsWith('/advance-lease')) {
          return Response.json({ producerEpoch: 2, allocationID: 'alloc-2' });
        }
        if (init?.method === 'DELETE')
          return Response.json({ session: { ...binding, deleted: true } });
        return Response.json({ session: binding });
      }) as unknown as typeof fetch,
    });

    await internal.advanceProducerLease('ses_1', {
      version: 1,
      principal,
      expectedEpoch: 1,
      transitionId: crypto.randomUUID(),
      nextAllocationID: 'alloc-2',
    });
    await internal.updateHostedMetadata('ses_1', { version: 1, principal, title: 'Renamed' });
    await internal.deleteHostedSession('ses_1', { version: 1, principal });

    expect(calls).toEqual([
      { url: `${ORIGIN}/internal/sessions/ses_1/advance-lease`, method: 'POST' },
      { url: `${ORIGIN}/internal/sessions/ses_1/metadata`, method: 'PATCH' },
      { url: `${ORIGIN}/internal/sessions/ses_1`, method: 'DELETE' },
    ]);
  });

  it('passes the authorized journal cleanup binding to the delete route unchanged', async () => {
    let body: unknown;
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(init?.body as string);
        return Response.json({ session: { ...binding, deleted: true } });
      }) as unknown as typeof fetch,
    });

    await expect(
      internal.deleteHostedSession('ses_1', {
        version: 1,
        principal,
        cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-1' },
      })
    ).resolves.toMatchObject({ ok: true, value: { session: { deleted: true } } });
    expect(body).toEqual({
      version: 1,
      principal,
      cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-1' },
    });
  });

  it('reads summaries, a list page and a nullable lookup', async () => {
    const responses = [
      Response.json({ summaries: [summary] }),
      Response.json({ summaries: [summary], nextCursor: null }),
      Response.json(null),
    ];
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async () => responses.shift() ?? Response.json(null)) as unknown as typeof fetch,
    });

    await expect(
      internal.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toMatchObject({ ok: true, value: { summaries: [{ sessionID: 'ses_1' }] } });
    await expect(
      internal.listSessionSummaries('user-1', { version: 1, tenant: principal.tenant })
    ).resolves.toMatchObject({ ok: true, value: { nextCursor: null } });
    await expect(
      internal.lookupSession('user-1', { version: 1, sessionID: 'ses_1' })
    ).resolves.toEqual({ ok: true, value: null });
  });

  it('accepts a worst-case 200-summary page above the old 512 KiB bound', async () => {
    // 512 three-byte CJK characters plus 512 JSON-escaped control characters per title: the
    // encoded page is well above 512 KiB and below the 2 MiB bound.
    const longTitle = `${'漢'.repeat(512)}${'\u0001'.repeat(512)}`;
    const summaries = Array.from({ length: 200 }, (_, index) => ({
      ...summary,
      sessionID: `ses_${index}`,
      title: longTitle,
    }));
    const body = JSON.stringify({ summaries });
    expect(body.length).toBeGreaterThan(512 * 1024);
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    const { api } = client(new Response(body, { headers: { 'content-type': 'application/json' } }));
    const result = await api.getSessionSummaries('user-1', {
      version: 1,
      tenant: principal.tenant,
      sessionIds: ['ses_1'],
    });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.code);
    expect(result.value.summaries).toHaveLength(200);
    expect(result.value.summaries[0]?.title).toHaveLength(1024);
  });

  it('returns a typed refusal for a scope, epoch or transport failure', async () => {
    const refusalClient = client(
      Response.json(
        {
          error: { code: 'epoch_conflict', message: 'The producer epoch changed', epoch: 2 },
        },
        { status: 409 }
      )
    );
    await expect(
      refusalClient.api.advanceProducerLease('ses_1', {
        version: 1,
        principal,
        expectedEpoch: 1,
        transitionId: crypto.randomUUID(),
        nextAllocationID: 'alloc-2',
      })
    ).resolves.toEqual({
      ok: false,
      status: 409,
      code: 'epoch_conflict',
      message: 'The producer epoch changed',
    });

    const failed = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async () => {
        throw new Error('connection refused at https://internal.example');
      }) as unknown as typeof fetch,
    });
    await expect(failed.deleteHostedSession('ses_1', { version: 1, principal })).resolves.toEqual({
      ok: false,
      status: null,
      code: 'transport_error',
      message: 'The Session Sync request did not complete',
    });
  });

  it('rejects a success body that does not match the contract', async () => {
    const { api } = client(Response.json({ summaries: 'not-an-array' }));
    await expect(
      api.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toMatchObject({ ok: false, code: 'invalid_response' });
  });

  it('reuses the canonical Session Sync tenant schema', () => {
    expect(sessionSyncTenantSchema).toBe(canonicalSessionSyncTenantSchema);
  });

  it('rejects malformed tenant identifiers in summary responses', async () => {
    const invalidOrganizationTenant = {
      ...summary,
      tenant: { type: 'organization' as const, id: 'organization-1' },
    };
    const overlongUserTenant = {
      ...summary,
      tenant: { type: 'user' as const, id: 'u'.repeat(257) },
    };
    for (const malformedSummary of [invalidOrganizationTenant, overlongUserTenant]) {
      const { api } = client(Response.json({ summaries: [malformedSummary] }));
      await expect(
        api.getSessionSummaries('user-1', {
          version: 1,
          tenant: principal.tenant,
          sessionIds: ['ses_1'],
        })
      ).resolves.toMatchObject({ ok: false, code: 'invalid_response' });
    }
  });

  it('classifies post-header body disconnects and timeouts as transport/timeout errors, not invalid_response', async () => {
    const disconnected = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('peer reset mid-body'));
            },
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    });
    await expect(
      disconnected.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toEqual({
      ok: false,
      status: null,
      code: 'transport_error',
      message: 'The Session Sync response stream failed',
    });

    const timedOut = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new DOMException('The operation timed out', 'TimeoutError'));
            },
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    });
    await expect(
      timedOut.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toEqual({
      ok: false,
      status: null,
      code: 'timeout',
      message: 'The Session Sync response timed out',
    });

    const forbiddenBrokenBody = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('peer reset mid-body'));
            },
          }),
          { status: 403 }
        )) as unknown as typeof fetch,
    });
    await expect(
      forbiddenBrokenBody.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toEqual({
      ok: false,
      status: 403,
      code: 'http_error',
      message: 'The service answered 403',
    });

    const badUtf8 = client(new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }));
    await expect(
      badUtf8.api.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toMatchObject({ ok: false, status: 200, code: 'invalid_response' });
  });

  it('classifies real AbortSignal.timeout aborts in both fetch and body phases as timeout', async () => {
    const fetchTimeout = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      timeoutMs: 15,
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted by signal')), {
            once: true,
          });
        })) as unknown as typeof fetch,
    });
    await expect(
      fetchTimeout.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toEqual({
      ok: false,
      status: null,
      code: 'timeout',
      message: 'The Session Sync request timed out',
    });

    const bodyTimeout = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      timeoutMs: 15,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener(
                'abort',
                () => controller.error(new Error('body aborted by signal')),
                { once: true }
              );
            },
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    });
    await expect(
      bodyTimeout.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toEqual({
      ok: false,
      status: null,
      code: 'timeout',
      message: 'The Session Sync response timed out',
    });
  });

  it('refuses a redirect without reading its body or forwarding the token', async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html>moved</html>'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetch, api } = client(
      new Response(body, {
        status: 302,
        headers: { location: 'https://redirect-target.example/' },
      })
    );

    await expect(
      api.precreateHostedSession('ses_1', { version: 1, principal, allocationID: 'alloc-1' })
    ).resolves.toEqual({
      ok: false,
      status: 302,
      code: 'transport_error',
      message: 'The Session Sync request was redirected',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it('does not wait for a redirect body whose cancellation stalls', async () => {
    let cancelStarted = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html>moved</html>'));
      },
      cancel() {
        cancelStarted = true;
        return new Promise<void>(() => {});
      },
    });
    const { fetch, api } = client(
      new Response(body, {
        status: 302,
        headers: { location: 'https://redirect-target.example/' },
      })
    );

    await expect(
      api.precreateHostedSession('ses_1', { version: 1, principal, allocationID: 'alloc-1' })
    ).resolves.toEqual({
      ok: false,
      status: 302,
      code: 'transport_error',
      message: 'The Session Sync request was redirected',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancelStarted).toBe(true);
  });

  it('clears its cancellable request timer when the response completes', async () => {
    const clearTimeout = vi.spyOn(globalThis, 'clearTimeout');
    const { api } = client(Response.json({ summaries: [] }));
    await expect(
      api.getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
    ).resolves.toMatchObject({ ok: true });
    expect(clearTimeout).toHaveBeenCalled();
  });

  it('cancels an in-flight fetch immediately when the client signal aborts', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let rejectFetch: ((error: Error) => void) | undefined;
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      timeoutMs: 60_000,
      signal: controller.signal,
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          requestSignal = init?.signal ?? undefined;
          rejectFetch = reject;
        })) as unknown as typeof fetch,
    });
    let settled = false;
    let result: Awaited<ReturnType<typeof internal.lookupSession>> | undefined;
    const pending = internal
      .lookupSession('user-1', { version: 1, sessionID: 'ses_1' })
      .then(value => {
        settled = true;
        result = value;
      });
    await flushMicrotasks();
    expect(requestSignal?.aborted).toBe(false);
    controller.abort();
    await flushMicrotasks();
    const settledAfterAbort = settled;
    rejectFetch?.(new Error('released'));
    await flushMicrotasks();
    await pending;
    expect(settledAfterAbort).toBe(true);
    expect(result).toEqual({
      ok: false,
      status: null,
      code: 'timeout',
      message: 'The Session Sync request timed out',
    });
    expect(requestSignal?.aborted).toBe(true);
  });

  it('cancels a late fetch response body that resolves after abort', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let resolveFetch: ((response: Response) => void) | undefined;
    let bodyCancelled = false;
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      timeoutMs: 60_000,
      signal: controller.signal,
      fetch: ((_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        })) as unknown as typeof fetch,
    });
    let settled = false;
    let result: Awaited<ReturnType<typeof internal.lookupSession>> | undefined;
    const pending = internal
      .lookupSession('user-1', { version: 1, sessionID: 'ses_1' })
      .then(value => {
        settled = true;
        result = value;
      });
    await flushMicrotasks();
    controller.abort();
    await flushMicrotasks();
    const settledAtAbort = settled;

    // The fetch ignores cancellation and only resolves after the caller already timed out.
    resolveFetch?.(
      new Response(
        new ReadableStream({
          cancel() {
            bodyCancelled = true;
          },
        }),
        { status: 200 }
      )
    );
    await flushMicrotasks();
    await pending;

    expect(settledAtAbort).toBe(true);
    expect(result).toEqual({
      ok: false,
      status: null,
      code: 'timeout',
      message: 'The Session Sync request timed out',
    });
    expect(bodyCancelled).toBe(true);
  });

  it('cancels a stalled response body immediately when the client signal aborts', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let releaseBody: (() => void) | undefined;
    let bodyCancelled = false;
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      timeoutMs: 60_000,
      signal: controller.signal,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              let released = false;
              const release = (error: Error) => {
                if (released) return;
                released = true;
                streamController.error(error);
              };
              releaseBody = () => release(new Error('released'));
            },
            cancel() {
              bodyCancelled = true;
            },
          }),
          { status: 200 }
        );
      }) as unknown as typeof fetch,
    });
    let settled = false;
    let result: Awaited<ReturnType<typeof internal.getSessionSummaries>> | undefined;
    const pending = internal
      .getSessionSummaries('user-1', {
        version: 1,
        tenant: principal.tenant,
        sessionIds: ['ses_1'],
      })
      .then(value => {
        settled = true;
        result = value;
      });
    await flushMicrotasks();
    expect(requestSignal?.aborted).toBe(false);
    controller.abort();
    await flushMicrotasks();
    const settledAfterAbort = settled;
    if (!settled) {
      releaseBody?.();
      await pending;
    } else {
      await pending;
    }
    expect(settledAfterAbort).toBe(true);
    expect(result).toEqual({
      ok: false,
      status: null,
      code: 'timeout',
      message: 'The Session Sync response timed out',
    });
    expect(requestSignal?.aborted).toBe(true);
    expect(bodyCancelled).toBe(true);
  });

  it('forwards generatedTitle on metadata updates and rejects setting both title and generatedTitle', async () => {
    let body: unknown;
    const internal = createSessionSyncInternalClient({
      origin: ORIGIN,
      token: 'service-token',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(init?.body as string);
        return Response.json({ session: { ...binding, title: 'Generated title' } });
      }) as unknown as typeof fetch,
    });

    await expect(
      internal.updateHostedMetadata('ses_1', {
        version: 1,
        principal,
        generatedTitle: 'Generated title',
      })
    ).resolves.toMatchObject({ ok: true, value: { session: { title: 'Generated title' } } });
    expect(body).toEqual({
      version: 1,
      principal,
      generatedTitle: 'Generated title',
    });

    expect(() =>
      internal.updateHostedMetadata('ses_1', {
        version: 1,
        principal,
        title: 'Manual title',
        generatedTitle: 'Generated title',
      })
    ).toThrow(/cannot both be set/);
  });
});
