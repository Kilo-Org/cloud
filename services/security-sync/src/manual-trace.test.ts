import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  STS_ISSUERS,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_SECURITY_SYNC_MANUAL_SYNC,
} from '@kilocode/sts-contracts';
import {
  createOrFindSecurityAgentCommandByOperationKey,
  createSecurityAgentCommand,
  markSecurityAgentCommandRetriesExhausted,
  transitionSecurityAgentCommandWithCurrentState,
} from '@kilocode/db';
import type * as DbModule from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { settleOperation } from '@kilocode/db/operation-ledger';
import worker, { type SecuritySyncQueueMessage } from './index.js';
import { processSecurityFindingDismissal } from './dismiss.js';
import { gitHubEgressFetchForOrganization } from './github-egress.js';
import { syncOwner, releaseOwnerSyncLease } from './sync.js';
import type * as SyncModule from './sync.js';
import { withTraceFetch } from './trace.js';

vi.mock('@kilocode/db', async importOriginal => {
  const {
    isTerminalSecurityAgentCommandTransitionOutcome,
    requireSecurityAgentCommandTransitionOrTerminal,
    SECURITY_COMMAND_FAILURE_RESULT_CODE,
  } = await importOriginal<typeof DbModule>();
  return {
    createOrFindSecurityAgentCommandByOperationKey: vi.fn(),
    createSecurityAgentCommand: vi.fn(),
    isTerminalSecurityAgentCommandTransitionOutcome,
    markSecurityAgentCommandQueueAdmissionFailed: vi.fn(),
    markSecurityAgentCommandRetriesExhausted: vi.fn(),
    requireSecurityAgentCommandTransitionOrTerminal,
    SECURITY_COMMAND_FAILURE_RESULT_CODE,
    transitionSecurityAgentCommandWithCurrentState: vi.fn(),
  };
});
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('@kilocode/db/operation-ledger', () => ({ settleOperation: vi.fn() }));
vi.mock('./dismiss.js', () => ({ processSecurityFindingDismissal: vi.fn() }));
vi.mock('./github-egress.js', () => ({ gitHubEgressFetchForOrganization: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ waitUntil: vi.fn() }));
vi.mock('./sync.js', async importOriginal => {
  const actual = await importOriginal<typeof SyncModule>();
  return { ...actual, syncOwner: vi.fn(), releaseOwnerSyncLease: vi.fn() };
});

const issuer = STS_ISSUERS.production;
const productionOrigin = 'https://security-sync.kilosessions.ai';
const controlConfig = { STS_ENVIRONMENT: 'production', STS_RESOURCE_ORIGIN: productionOrigin };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const kid = 'security-sync-trace-test';
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' };

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
const TRACESTATE = 'vendor=value,other=two';

function controlHeaders(scope: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ typ: 'at+jwt', kid, alg: 'EdDSA' }));
  const claims = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: 'security-sync',
      scope,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      env: 'production',
    })
  );
  const unsigned = `${header.toString('base64url')}.${claims.toString('base64url')}`;
  const token = `${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString('base64url')}`;
  return { authorization: `Bearer ${token}` };
}

const syncPayload = {
  schemaVersion: 1,
  owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  actor: { id: 'user-123', email: 'owner@example.com', name: 'Owner Example' },
  repoFullName: 'kilo/repo',
};

const dismissPayload = {
  schemaVersion: 1,
  owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  actor: { id: 'user-123', email: 'owner@example.com' },
  findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  installationId: 'installation-123',
  reason: 'not_used',
  comment: 'No production usage',
};

function syncMessageBody(traceContext?: { traceparent: string; tracestate?: string }) {
  return {
    schemaVersion: 1,
    commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    messageId: 'manual-sync-message',
    trigger: 'manual' as const,
    owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    ownerKey: 'org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    chunkIndex: 0,
    chunkCount: 1,
    dispatchedAt: '2026-05-18T08:30:00.000Z',
    actor: { id: 'user-123' },
    ...(traceContext ? { trace_context: traceContext } : {}),
  };
}

function dismissMessageBody(traceContext?: { traceparent: string; tracestate?: string }) {
  return {
    ...dismissPayload,
    kind: 'dismiss' as const,
    commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    messageId: 'dismiss-message',
    dispatchedAt: '2026-05-18T08:30:00.000Z',
    ...(traceContext ? { trace_context: traceContext } : {}),
  };
}

function makeRequest(
  path: string,
  scope: string,
  payload: unknown,
  traceHeaders: Record<string, string>
) {
  return new Request(`https://security-sync.test${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...controlHeaders(scope),
      ...traceHeaders,
    },
    body: JSON.stringify(payload),
  });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function headersOf(input: RequestInfo | URL, init?: RequestInit): Headers {
  if (init?.headers !== undefined) {
    return new Headers(init.headers);
  }
  return new Headers(input instanceof Request ? input.headers : undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(createSecurityAgentCommand).mockResolvedValue({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  } as never);
  vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValue({
    transitioned: true,
    command: {},
  } as never);
  vi.mocked(markSecurityAgentCommandRetriesExhausted).mockResolvedValue({
    transitioned: true,
    command: {},
  } as never);
  vi.mocked(settleOperation).mockResolvedValue({ settled: true, row: {} } as never);
  vi.mocked(releaseOwnerSyncLease).mockResolvedValue({ released: true });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (urlOf(input) === `${issuer}/.well-known/jwks.json`) {
      return Response.json({ keys: [jwk] });
    }
    return Response.json({});
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('manual route trace propagation', () => {
  it('attaches valid trace context to manual sync and dismissal queue commands', async () => {
    const syncBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    const syncResponse = await worker.fetch(
      makeRequest('/internal/manual-sync', STS_SECURITY_SYNC_MANUAL_SYNC.scope, syncPayload, {
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
            syncBatches.push(batch);
          },
        },
      } as unknown as CloudflareEnv
    );
    expect(syncResponse.status).toBe(202);
    expect(syncBatches[0]?.[0]?.body).toMatchObject({
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });

    const dismissBatches: MessageSendRequest<unknown>[][] = [];
    const dismissResponse = await worker.fetch(
      makeRequest(
        '/internal/dismiss-finding',
        STS_SECURITY_SYNC_DISMISS_FINDING.scope,
        dismissPayload,
        { traceparent: TRACEPARENT, tracestate: TRACESTATE }
      ),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        DISMISS_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<unknown>[]) => {
            dismissBatches.push(batch);
          },
        },
      } as unknown as CloudflareEnv
    );
    expect(dismissResponse.status).toBe(202);
    expect(dismissBatches[0]?.[0]?.body).toMatchObject({
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
  });

  it('drops a malformed tracestate but keeps a valid traceparent', async () => {
    const batches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    await worker.fetch(
      makeRequest('/internal/manual-sync', STS_SECURITY_SYNC_MANUAL_SYNC.scope, syncPayload, {
        traceparent: TRACEPARENT,
        tracestate: 'bad\u0001state',
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
            batches.push(batch);
          },
        },
      } as unknown as CloudflareEnv
    );
    const body = batches[0]?.[0]?.body as { trace_context?: Record<string, string> } | undefined;
    const traceContext = body?.trace_context;
    expect(traceContext).toEqual({ traceparent: TRACEPARENT });
    expect('tracestate' in (traceContext ?? {})).toBe(false);
  });

  it('omits trace_context when the inbound traceparent is malformed', async () => {
    const batches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    const response = await worker.fetch(
      makeRequest('/internal/manual-sync', STS_SECURITY_SYNC_MANUAL_SYNC.scope, syncPayload, {
        traceparent: `ff-${TRACE_ID}-00f067aa0ba902b7-01`,
        tracestate: TRACESTATE,
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
            batches.push(batch);
          },
        },
      } as unknown as CloudflareEnv
    );
    expect(response.status).toBe(202);
    expect(batches).toHaveLength(1);
    const body = batches[0]?.[0]?.body;
    expect(body).toBeDefined();
    expect('trace_context' in (body ?? {})).toBe(false);
  });
});

describe('queue trace compatibility and continuation', () => {
  it('processes untraced and malformed-carrier queued commands and omits traceId', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: [] } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            body: syncMessageBody({ traceparent: 'not-a-traceparent', tracestate: 'bad' }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(syncOwner).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    for (const call of info.mock.calls) {
      expect(call[1] ?? {}).not.toHaveProperty('traceId');
    }

    vi.mocked(processSecurityFindingDismissal).mockResolvedValue({
      dismissed: true,
      findingSource: 'dependabot',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });
    const dismissAck = vi.fn();
    const dismissRetry = vi.fn();
    await worker.queue(
      {
        messages: [
          {
            body: { ...dismissMessageBody(), trace_context: 'bad' },
            ack: dismissAck,
            retry: dismissRetry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );
    expect(processSecurityFindingDismissal).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.not.objectContaining({ trace_context: expect.anything() }),
      })
    );
    expect(dismissAck).toHaveBeenCalledTimes(1);
    expect(dismissRetry).not.toHaveBeenCalled();
  });

  it('strips structurally invalid trace_context carriers without rejecting queued commands', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: [] } as never);
    const acks = [vi.fn(), vi.fn(), vi.fn()];
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            body: { ...syncMessageBody(), trace_context: 'bad' },
            ack: acks[0],
            retry,
          },
          {
            body: { ...syncMessageBody(), trace_context: null },
            ack: acks[1],
            retry,
          },
          {
            body: { ...syncMessageBody(), trace_context: { traceparent: 42 } },
            ack: acks[2],
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: {} as Hyperdrive,
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(syncOwner).toHaveBeenCalledTimes(3);
    for (const ack of acks) expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    for (const call of info.mock.calls) {
      expect(call[1] ?? {}).not.toHaveProperty('traceId');
    }
  });

  it('preserves trace_context on continuation chunks and correlates logs', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 1,
      errors: 0,
      staleRepos: [],
      exhaustedBudget: true,
      remainingRepoCount: 2,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: syncMessageBody({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
        SYNC_QUEUE: {
          sendBatch: async batch => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    expect(queuedBatches[0]?.[0]?.body).toMatchObject({
      chunkIndex: 1,
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    const continuationLog = info.mock.calls.find(
      ([message]) => message === 'Security sync continuation enqueued'
    );
    expect(continuationLog?.[1]).toMatchObject({ traceId: TRACE_ID });
    expect(ack).toHaveBeenCalledTimes(1);
  });
});

describe('outbound GitHub fetch trace propagation', () => {
  async function runSyncWithFetch(
    egress: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | null
  ) {
    const captured: { url: string; headers: Headers }[] = [];
    vi.mocked(gitHubEgressFetchForOrganization).mockResolvedValue(egress as never);
    vi.mocked(syncOwner).mockImplementation(async params => {
      const resolved = await params.githubEgress?.();
      const response = await (resolved ?? fetch)('https://api.github.com/repos/kilo/repo', {
        headers: { Authorization: 'Bearer token', Accept: 'application/vnd.github+json' },
      });
      expect(response.ok).toBe(true);
      return { synced: 1, errors: 0, staleRepos: [] } as never;
    });
    const globalFetch = vi.mocked(globalThis.fetch);
    const baseImplementation = globalFetch.getMockImplementation();
    globalFetch.mockImplementation(async (input, init) => {
      if (urlOf(input) === `${issuer}/.well-known/jwks.json`) {
        return Response.json({ keys: [jwk] });
      }
      captured.push({ url: urlOf(input), headers: headersOf(input, init) });
      return Response.json({});
    });
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue(
      {
        messages: [
          {
            body: syncMessageBody({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    if (baseImplementation) globalFetch.mockImplementation(baseImplementation);
    return captured;
  }

  it('adds traceparent and tracestate to direct manual sync fetches', async () => {
    const captured = await runSyncWithFetch(null);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(captured[0]?.headers.get('tracestate')).toBe(TRACESTATE);
    expect(captured[0]?.headers.get('authorization')).toBe('Bearer token');
  });

  it('adds trace headers to organization-scoped egress fetches', async () => {
    const egressCaptured: Headers[] = [];
    const captured = await runSyncWithFetch(async (input, init) => {
      egressCaptured.push(headersOf(input, init));
      return Response.json({});
    });
    expect(captured).toHaveLength(0);
    expect(egressCaptured).toHaveLength(1);
    expect(egressCaptured[0]?.get('traceparent')).toBe(TRACEPARENT);
    expect(egressCaptured[0]?.get('tracestate')).toBe(TRACESTATE);
    expect(egressCaptured[0]?.get('authorization')).toBe('Bearer token');
  });

  it('removes an inherited stale tracestate when the validated trace has none', async () => {
    const captured: Headers[] = [];
    const tracedFetch = withTraceFetch(
      { traceparent: TRACEPARENT, traceId: TRACE_ID },
      async (input, init) => {
        captured.push(headersOf(input, init));
        return Response.json({});
      }
    );

    await tracedFetch(
      new Request('https://api.github.com/repos/kilo/repo', {
        headers: { tracestate: 'stale=request' },
      })
    );
    await tracedFetch('https://api.github.com/repos/kilo/repo', {
      headers: { tracestate: 'stale=init' },
    });

    expect(captured).toHaveLength(2);
    for (const headers of captured) {
      expect(headers.get('traceparent')).toBe(TRACEPARENT);
      expect(headers.has('tracestate')).toBe(false);
    }
  });

  async function runDismissWithFetch(
    egress: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | null
  ) {
    const egressCaptured: Headers[] = [];
    const globalCaptured: Headers[] = [];
    vi.mocked(gitHubEgressFetchForOrganization).mockResolvedValue(
      (egress
        ? async (input: RequestInfo | URL, init?: RequestInit) => {
            egressCaptured.push(headersOf(input, init));
            return Response.json({});
          }
        : null) as never
    );
    vi.mocked(processSecurityFindingDismissal).mockImplementation(async params => {
      const resolved = await params.githubEgress?.();
      const response = await (resolved ?? fetch)(
        'https://api.github.com/repositories/1/dependabot/alerts/42',
        {
          method: 'PATCH',
          headers: { Authorization: 'Bearer token', Accept: 'application/vnd.github+json' },
          body: '{}',
        }
      );
      expect(response.ok).toBe(true);
      return {
        dismissed: true,
        findingSource: 'dependabot',
        commandStatus: 'succeeded',
        resultCode: 'FINDING_DISMISSED',
      };
    });
    const globalFetch = vi.mocked(globalThis.fetch);
    globalFetch.mockImplementation(async (input, init) => {
      if (urlOf(input) === `${issuer}/.well-known/jwks.json`) {
        return Response.json({ keys: [jwk] });
      }
      globalCaptured.push(headersOf(input, init));
      return Response.json({});
    });
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue(
      {
        messages: [
          {
            body: dismissMessageBody({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    return { egressCaptured, globalCaptured };
  }

  it('adds trace headers to direct manual dismissal fetches', async () => {
    const { globalCaptured, egressCaptured } = await runDismissWithFetch(null);
    expect(egressCaptured).toHaveLength(0);
    expect(globalCaptured).toHaveLength(1);
    expect(globalCaptured[0]?.get('traceparent')).toBe(TRACEPARENT);
    expect(globalCaptured[0]?.get('tracestate')).toBe(TRACESTATE);
    expect(globalCaptured[0]?.get('authorization')).toBe('Bearer token');
  });

  it('adds trace headers to organization-scoped dismissal egress fetches', async () => {
    const { globalCaptured, egressCaptured } = await runDismissWithFetch(async () =>
      Response.json({})
    );
    expect(globalCaptured).toHaveLength(0);
    expect(egressCaptured).toHaveLength(1);
    expect(egressCaptured[0]?.get('traceparent')).toBe(TRACEPARENT);
    expect(egressCaptured[0]?.get('tracestate')).toBe(TRACESTATE);
    expect(egressCaptured[0]?.get('authorization')).toBe('Bearer token');
  });
});

describe('queue failure trace attribution', () => {
  it('logs traceId and still retries when manual sync processing fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(syncOwner).mockRejectedValue(new Error('github unavailable'));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: syncMessageBody({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    const failureLog = errorLog.mock.calls.find(
      ([message]) => message === 'Security sync queue processing failed'
    );
    expect(failureLog?.[1]).toMatchObject({
      traceId: TRACE_ID,
      command_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      error_type: 'Error',
    });
  });

  it('attributes traceId on retry exhaustion while preserving retry behavior', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(syncOwner).mockRejectedValue(new Error('github unavailable'));
    vi.mocked(releaseOwnerSyncLease).mockResolvedValue({ released: true });
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 4,
            body: syncMessageBody({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: {} as Hyperdrive,
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    const leaseLog = info.mock.calls.find(
      ([message]) => message === 'Security sync lease released'
    );
    expect(leaseLog?.[1]).toMatchObject({ reason: 'retries_exhausted', traceId: TRACE_ID });
    const failureLog = errorLog.mock.calls.find(
      ([message]) => message === 'Security sync queue processing failed'
    );
    expect(failureLog?.[1]).toMatchObject({
      traceId: TRACE_ID,
      attempts: 4,
      result_code: 'QUEUE_RETRIES_EXHAUSTED',
    });
  });

  it('attributes traceId when exhaustion recording fails or delivery is already terminal', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(syncOwner).mockRejectedValue(new Error('github unavailable'));
    vi.mocked(releaseOwnerSyncLease).mockResolvedValue({ released: false });
    vi.mocked(markSecurityAgentCommandRetriesExhausted).mockRejectedValueOnce(
      new Error('db unavailable')
    );
    const retry = vi.fn();
    const ack = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 4,
            body: syncMessageBody({ traceparent: TRACEPARENT }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: {} as Hyperdrive,
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    const rejectedLog = info.mock.calls.find(
      ([message]) => message === 'Security sync lease release rejected'
    );
    expect(rejectedLog?.[1]).toMatchObject({ reason: 'retries_exhausted', traceId: TRACE_ID });
    const recordFailureLog = errorLog.mock.calls.find(
      ([message]) => message === 'Failed to record exhausted Security Agent command'
    );
    expect(recordFailureLog?.[1]).toMatchObject({ traceId: TRACE_ID, attempts: 4 });
    const queueFailureLog = errorLog.mock.calls.find(
      ([message]) => message === 'Security sync queue processing failed'
    );
    expect(queueFailureLog?.[1]).toMatchObject({ traceId: TRACE_ID, attempts: 4 });
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);

    vi.mocked(markSecurityAgentCommandRetriesExhausted).mockResolvedValueOnce({
      transitioned: false,
      command: { status: 'succeeded', result_code: 'SYNCED' },
    } as never);
    const terminalAck = vi.fn();
    const terminalRetry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 4,
            body: syncMessageBody({ traceparent: TRACEPARENT }),
            ack: terminalAck,
            retry: terminalRetry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: {} as Hyperdrive,
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    const terminalLog = info.mock.calls.find(
      ([message]) => message === 'Security Agent command delivery already terminal after failure'
    );
    expect(terminalLog?.[1]).toMatchObject({ traceId: TRACE_ID, attempts: 4 });
    expect(terminalAck).toHaveBeenCalledTimes(1);
    expect(terminalRetry).not.toHaveBeenCalled();
  });

  it('logs traceId for dismissed command completion and keeps errors retryable', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(processSecurityFindingDismissal).mockRejectedValue(new Error('retry dismissal'));
    const retry = vi.fn();
    const ack = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: dismissMessageBody({ traceparent: TRACEPARENT }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    const failureLog = errorLog.mock.calls.find(
      ([message]) => message === 'Security sync queue processing failed'
    );
    expect(failureLog?.[1]).toMatchObject({ traceId: TRACE_ID, error_type: 'Error' });

    vi.mocked(processSecurityFindingDismissal).mockResolvedValue({
      dismissed: true,
      findingSource: 'dependabot',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });
    const successAck = vi.fn();
    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: dismissMessageBody({ traceparent: TRACEPARENT }),
            ack: successAck,
            retry: vi.fn(),
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );
    const completionLog = info.mock.calls.find(
      ([message]) => message === 'Security Agent dismissal command completed'
    );
    expect(completionLog?.[1]).toMatchObject({ traceId: TRACE_ID });
  });

  it('correlates reused manual commands with traceId without duplicate sends', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const sendBatch = vi.fn();
    vi.mocked(createOrFindSecurityAgentCommandByOperationKey).mockResolvedValue({
      command: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', status: 'succeeded' },
      created: false,
    } as never);

    await worker.fetch(
      makeRequest(
        '/internal/manual-sync',
        STS_SECURITY_SYNC_MANUAL_SYNC.scope,
        { ...syncPayload, operationKey: 'operation-key-1' },
        { traceparent: TRACEPARENT }
      ),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: { sendBatch },
      } as unknown as CloudflareEnv
    );

    expect(sendBatch).not.toHaveBeenCalled();
    const reuseLog = info.mock.calls.find(
      ([message]) => message === 'Security command reused for an existing operation key'
    );
    expect(reuseLog?.[1]).toMatchObject({ traceId: TRACE_ID });
  });
});

describe('untraced and scheduled dispatch', () => {
  it('does not attach trace_context to scheduled messages or resolve egress lazily', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    vi.mocked(getWorkerDb)
      .mockReturnValueOnce({
        select: () => ({
          from: () => ({
            where: async () => [
              {
                owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                owned_by_user_id: null,
                config: { auto_sync_enabled: true },
              },
            ],
          }),
        }),
      } as never)
      .mockReturnValueOnce({} as never);
    vi.mocked(syncOwner).mockResolvedValue({ synced: 0, errors: 0, staleRepos: [] } as never);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    await worker.scheduled(
      { cron: '0 */6 * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async batch => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    expect(queuedBatches).toHaveLength(1);
    const queuedMessage = queuedBatches[0]?.[0]?.body;
    expect(queuedMessage).toBeDefined();
    expect('trace_context' in (queuedMessage ?? {})).toBe(false);
    const ack = vi.fn();
    await worker.queue(
      { messages: [{ body: queuedMessage, ack, retry: vi.fn() }] } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );
    expect(syncOwner).toHaveBeenCalledTimes(1);
    expect(gitHubEgressFetchForOrganization).not.toHaveBeenCalled();
    const completionLog = info.mock.calls.find(
      ([message]) => message === 'Security sync completed for owner'
    );
    expect(completionLog).toBeDefined();
    expect(completionLog?.[1]).not.toHaveProperty('traceId');
    expect(ack).toHaveBeenCalledTimes(1);
  });
});
