import {
  hostedWorkspacePullRequestRefreshRequestSchema,
  hostedWorkspacePullRequestRefreshResultSchema,
} from '@kilocode/session-ingest-contracts';
import type { MintRequest } from '@kilocode/sts-contracts';
import * as stsSender from '@kilocode/worker-utils/sts-sender';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env, TRPCContext } from '../../types.js';
import type * as workspacePullRequestModule from '../../session/workspace-pull-request.js';
import { STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH } from '@kilocode/sts-contracts';
import { router } from '../auth.js';
import { logger } from '../../logger.js';
import { refreshHostedWorkspacePullRequest } from './hosted-workspace-pull-request-refresh.js';
import {
  workspacePullRequestKey,
  type WorkspacePullRequestTarget,
} from '../../session/workspace-pull-request.js';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  hasOrganizationAccess: vi.fn(),
  getPgDb: vi.fn(() => ({})),
}));
vi.mock('../../db/pg.js', () => ({ getPgDb: mocks.getPgDb }));
vi.mock('../../session/workspace-pull-request.js', async importOriginal => {
  const actual = await importOriginal<typeof workspacePullRequestModule>();
  return { ...actual, readWorkspacePullRequestSummaries: mocks.read };
});
vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, hasOrganizationAccess: mocks.hasOrganizationAccess };
});
// The real token reader, observed for the invocation context it receives.
vi.mock('@kilocode/worker-utils/sts-sender', async importOriginal => {
  const actual = await importOriginal<typeof stsSender>();
  return { ...actual, readStsToken: vi.fn(actual.readStsToken) };
});

const userId = 'oauth/google:workspace-owner';
const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111' as const;

function pullRequest() {
  return {
    url: 'https://github.com/Kilo-Org/cloud/pull/142',
    number: 142,
    state: 'open' as const,
    title: 'Expose hosted workspace PR status',
    headSha: 'a'.repeat(40),
    lastSyncedAt: '2026-10-21T12:00:00.000Z',
    review: { decision: 'approved' as const, available: true, pending: false },
    checks: {
      total: 1,
      passed: 1,
      failed: 0,
      pending: 0,
      skipped: 0,
      unknown: 0,
      complete: true,
      available: true,
    },
    conversations: { unresolved: 0, complete: true },
    mergeability: { mergeable: true, state: 'clean', complete: true },
    partial: false,
    unavailable: [],
  };
}

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId,
    userId,
    organizationId: null,
    name: 'Cloud workspace',
    repositoryProvider: 'github' as const,
    gitUrl: 'https://github.com/Kilo-Org/cloud',
    gitBranch: 'feature/workspace-pr',
    profileId: null,
    deletionState: 'active' as const,
    created: 1_760_000_000_000,
    updated: 1_760_000_001_000,
    lastActivity: 1_760_000_002_000,
    sessions: [],
    nextSessionCursor: null,
    ...overrides,
  };
}

function fixture(
  options: {
    workspace?: Record<string, unknown> | null;
    summary?: unknown;
    env?: Record<string, unknown>;
    executionCtx?: { waitUntil(promise: Promise<unknown>): void };
    requestHeaders?: Record<string, string>;
  } = {}
) {
  const getCloudAgentWorkspace = vi.fn(async () =>
    options.workspace === undefined ? workspace() : options.workspace
  );
  const durableObjectAccess = vi.fn(() => {
    throw new Error('Workspace PR refresh must not access Durable Objects');
  });
  const ctx = {
    env: {
      SESSION_INGEST: { getCloudAgentWorkspace },
      CLOUD_AGENT_SESSION: { idFromName: durableObjectAccess, get: durableObjectAccess },
      SANDBOX_SESSION: { idFromName: durableObjectAccess, get: durableObjectAccess },
      INTERNAL_API_SECRET: 'internal-secret',
      KILOCODE_BACKEND_BASE_URL: 'https://api.test',
      ...options.env,
    } as unknown as Env,
    userId,
    authToken: 'authenticated-user-token',
    request: new Request('https://worker.test/trpc/refreshHostedWorkspacePullRequest', {
      ...(options.requestHeaders === undefined ? {} : { headers: options.requestHeaders }),
    }),
    ...(options.executionCtx === undefined ? {} : { executionCtx: options.executionCtx }),
  } satisfies TRPCContext;

  mocks.read.mockImplementation(
    async (_env: unknown, params: { workspaces: WorkspacePullRequestTarget[] }) =>
      new Map(
        options.summary === undefined
          ? []
          : params.workspaces.map(target => [workspacePullRequestKey(target), options.summary])
      )
  );
  return {
    caller: router({ refreshHostedWorkspacePullRequest }).createCaller(ctx),
    getCloudAgentWorkspace,
    durableObjectAccess,
  };
}

function backendResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function streamedBackendResponse(bytes: Uint8Array, chunkCount: number) {
  const chunkSize = Math.ceil(bytes.byteLength / chunkCount);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function paddedRefreshJson(targetBytes: number): Uint8Array {
  const json = JSON.stringify({ status: 'refreshed', retryAt: null });
  const bytes = new Uint8Array(targetBytes);
  bytes.fill(0x20, json.length);
  bytes.set(new TextEncoder().encode(json), 0);
  return bytes;
}

const fetchMock = vi.fn();

beforeEach(() => {
  mocks.read.mockReset();
  mocks.hasOrganizationAccess.mockReset();
  mocks.getPgDb.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

describe('refreshHostedWorkspacePullRequest', () => {
  it('refreshes through the authenticated internal route and returns the summary', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'refreshed', retryAt: null });
    expect(result.pullRequest).toMatchObject({ number: 142 });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test/api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'internal-secret',
        },
        body: JSON.stringify({ workspaceId, userId, organizationId: null }),
        signal: expect.any(AbortSignal),
        redirect: 'manual',
      }
    );
    expect(test.durableObjectAccess).not.toHaveBeenCalled();
  });

  it('forwards valid W3C trace context to the internal refresh request', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const test = fixture({
      summary: pullRequest(),
      requestHeaders: {
        traceparent,
        tracestate: 'congo=t61rcWkgMzE',
      },
    });

    await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      traceparent,
      tracestate: 'congo=t61rcWkgMzE',
      'content-type': 'application/json',
      'x-internal-api-key': 'internal-secret',
    });
  });

  it('drops the entire trace context when traceparent is malformed', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
    const test = fixture({
      summary: pullRequest(),
      requestHeaders: {
        traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
        tracestate: 'congo=t61rcWkgMzE',
      },
    });

    await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      'content-type': 'application/json',
      'x-internal-api-key': 'internal-secret',
    });
  });

  it('drops an oversized tracestate while preserving a valid traceparent', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const test = fixture({
      summary: pullRequest(),
      requestHeaders: {
        traceparent,
        tracestate: 'a'.repeat(513),
      },
    });

    await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      traceparent,
      'content-type': 'application/json',
      'x-internal-api-key': 'internal-secret',
    });
  });

  it('preserves a path-prefixed backend base URL', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
    const test = fixture({
      summary: pullRequest(),
      env: { KILOCODE_BACKEND_BASE_URL: 'https://api.test/root/' },
    });

    await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.test/root/api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh'
    );
  });

  it('keeps cached data and reports a rate limit', async () => {
    fetchMock.mockResolvedValueOnce(
      backendResponse({ status: 'rate_limited', retryAt: '2026-10-22T00:00:00.000Z' })
    );
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({
      status: 'rate_limited',
      retryAt: '2026-10-22T00:00:00.000Z',
    });
    expect(result.pullRequest).toMatchObject({ number: 142 });
  });

  it('keeps cached data when the owner has no GitHub integration', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'no_integration', retryAt: null }));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'no_integration', retryAt: null });
    expect(result.pullRequest).toMatchObject({ number: 142 });
  });

  it('keeps cached data when the refresh backend fails', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ error: 'boom' }, 500));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'failed', retryAt: null });
    expect(result.pullRequest).toMatchObject({ number: 142 });
  });

  it('keeps cached data when the backend returns an invalid result', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'surprise' }));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'failed', retryAt: null });
    expect(result.pullRequest).toMatchObject({ number: 142 });
  });

  it('accepts a streamed valid refresh response of exactly 256 KiB', async () => {
    fetchMock.mockResolvedValueOnce(streamedBackendResponse(paddedRefreshJson(256 * 1024), 3));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'refreshed', retryAt: null });
    expect(result.pullRequest).toEqual(pullRequest());
  });

  it('keeps cached data when a streamed valid refresh response exceeds 256 KiB', async () => {
    fetchMock.mockResolvedValueOnce(streamedBackendResponse(paddedRefreshJson(256 * 1024 + 1), 3));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'failed', retryAt: null });
    expect(result.pullRequest).toEqual(pullRequest());
  });

  it('keeps cached data when the backend is unreachable', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'failed', retryAt: null });
    expect(result.pullRequest).toMatchObject({ number: 142 });
  });

  it('reports not found when the backend says the workspace disappeared', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ error: 'Workspace not found' }, 404));
    const test = fixture({ summary: pullRequest() });

    await expect(
      test.caller.refreshHostedWorkspacePullRequest({ workspaceId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports no PR only when no verified PR exists', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'no_pr', retryAt: null }));
    const test = fixture();

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'no_pr', retryAt: null });
    expect(result.pullRequest).toBeNull();
  });

  it('does not report no PR when a workspace-level PR is still cached', async () => {
    fetchMock.mockResolvedValueOnce(backendResponse({ status: 'no_pr', retryAt: null }));
    const test = fixture({ summary: pullRequest() });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh.status).toBe('refreshed');
    expect(result.pullRequest).toMatchObject({ number: 142 });
  });

  it('reports unavailable without calling the backend when the internal secret is missing', async () => {
    const test = fixture({ summary: pullRequest(), env: { INTERNAL_API_SECRET: undefined } });

    const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

    expect(result.refresh).toEqual({ status: 'unavailable', retryAt: null });
    expect(result.pullRequest).toMatchObject({ number: 142 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('failure log telemetry', () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const traceId = '4'.repeat(32);
    let restoreWithFields: (() => void) | undefined;

    afterEach(() => {
      restoreWithFields?.();
      restoreWithFields = undefined;
    });

    function captureFailureLogs() {
      const error = vi.fn();
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ error } as never);
      restoreWithFields = () => withFields.mockRestore();
      return { withFields, error };
    }

    function loggedFields(withFields: ReturnType<typeof captureFailureLogs>['withFields']) {
      return withFields.mock.calls.map(([fields]) => fields);
    }

    it('correlates fetch failures with the parsed trace id and logs bounded error attribution', async () => {
      const rawMessage = `network down ${'x'.repeat(10_000)}`;
      fetchMock.mockRejectedValueOnce(new Error(rawMessage));
      const logs = captureFailureLogs();
      const test = fixture({
        summary: pullRequest(),
        requestHeaders: { traceparent },
      });

      const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(result.refresh).toEqual({ status: 'failed', retryAt: null });
      expect(logs.error).toHaveBeenCalledWith('hosted workspace PR refresh request failed');
      expect(loggedFields(logs.withFields)).toEqual([
        {
          traceId,
          errorClass: 'Error',
          error: expect.any(String),
        },
      ]);
      const logged = loggedFields(logs.withFields)[0] as { error: string };
      expect(logged.error.length).toBeLessThan(rawMessage.length);
      expect(logged.error.length).toBeLessThanOrEqual(4 * 1024);
    });

    it('omits traceId from failure logs when traceparent is malformed', async () => {
      fetchMock.mockRejectedValueOnce(new Error('network down'));
      const logs = captureFailureLogs();
      const test = fixture({
        summary: pullRequest(),
        requestHeaders: {
          traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
        },
      });

      await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(logs.error).toHaveBeenCalledWith('hosted workspace PR refresh request failed');
      expect(loggedFields(logs.withFields)).toEqual([
        {
          errorClass: 'Error',
          error: 'network down',
        },
      ]);
    });

    it.each([
      {
        name: 'backend rejection',
        setup: () => fetchMock.mockResolvedValueOnce(backendResponse({ error: 'no' }, 403)),
      },
      {
        name: 'backend failure status',
        setup: () => fetchMock.mockResolvedValueOnce(backendResponse({ error: 'boom' }, 500)),
      },
      {
        name: 'invalid result',
        setup: () => fetchMock.mockResolvedValueOnce(backendResponse({ status: 'surprise' })),
      },
    ])('includes the parsed trace id on %s failure logs', async ({ setup }) => {
      setup();
      const logs = captureFailureLogs();
      const test = fixture({
        summary: pullRequest(),
        requestHeaders: { traceparent },
      });

      await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(logs.error).toHaveBeenCalledOnce();
      for (const fields of loggedFields(logs.withFields)) {
        expect(fields).toMatchObject({ traceId });
      }
    });

    it('includes the parsed trace id when no credential is available', async () => {
      const logs = captureFailureLogs();
      const test = fixture({
        summary: pullRequest(),
        env: { INTERNAL_API_SECRET: undefined },
        requestHeaders: { traceparent },
      });

      await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(logs.error).toHaveBeenCalledOnce();
      for (const fields of loggedFields(logs.withFields)) {
        expect(fields).toMatchObject({ traceId });
      }
    });
  });

  describe('production STS', () => {
    const MINTED = 'minted.refresh.token';
    const KEY = 'synthetic-cloud-agent-next-test-broker-key';

    function stsBinding(answer: 'issued' | 'denied') {
      return {
        mintTokens: vi.fn(async (request: MintRequest) => ({
          status: 'ok' as const,
          tokens: request.tokens.map(({ audience, scope }) =>
            answer === 'issued'
              ? {
                  status: 'issued' as const,
                  audience,
                  scope,
                  token: MINTED,
                  jti: 'jti-refresh',
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                }
              : { status: 'denied' as const, audience, scope, reason: 'scope_not_allowed' as const }
          ),
        })),
      };
    }

    it('presents only the refresh token to the web origin', async () => {
      fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
      const STS = stsBinding('issued');
      const executionCtx = { waitUntil: vi.fn() };
      const test = fixture({
        summary: pullRequest(),
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: KEY,
          STS,
          KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
        },
        executionCtx,
      });

      const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(result.refresh).toEqual({ status: 'refreshed', retryAt: null });
      expect(STS.mintTokens).toHaveBeenCalledWith(
        { tokens: [STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH] },
        expect.any(String)
      );
      expect(vi.mocked(stsSender.readStsToken)).toHaveBeenLastCalledWith(
        STS,
        STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
        executionCtx,
        {
          signal: undefined,
          brokerProof: { key: KEY, caller: 'cloud-agent-next', environment: 'production' },
        }
      );
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
        'content-type': 'application/json',
        authorization: `Bearer ${MINTED}`,
      });
    });
    it('never falls back to the secret in production without the STS binding', async () => {
      const test = fixture({
        summary: pullRequest(),
        env: {
          ENVIRONMENT: 'production',
          KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
        },
      });

      const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(result.refresh).toEqual({ status: 'unavailable', retryAt: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('uses the local shared key outside production', async () => {
      fetchMock.mockResolvedValueOnce(backendResponse({ status: 'refreshed', retryAt: null }));
      const STS = stsBinding('issued');
      const test = fixture({
        summary: pullRequest(),
        env: {
          ENVIRONMENT: 'e2e',
          STS,
          KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
        },
      });

      await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(STS.mintTokens).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
        'content-type': 'application/json',
        'x-internal-api-key': 'internal-secret',
      });
    });

    it('never mints for a backend outside the web production origins', async () => {
      const STS = stsBinding('issued');
      const test = fixture({
        summary: pullRequest(),
        env: { ENVIRONMENT: 'production', STS },
      });

      const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(result.refresh).toEqual({ status: 'unavailable', retryAt: null });
      expect(STS.mintTokens).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends nothing and never the secret when STS denies the token', async () => {
      const test = fixture({
        summary: pullRequest(),
        env: {
          ENVIRONMENT: 'production',
          STS_BROKER_CALLER_HMAC_KEY: KEY,
          STS: stsBinding('denied'),
          KILOCODE_BACKEND_BASE_URL: 'https://app.kilo.ai',
        },
      });

      const result = await test.caller.refreshHostedWorkspacePullRequest({ workspaceId });

      expect(result.refresh).toEqual({ status: 'unavailable', retryAt: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('returns not found for an unauthorized or missing workspace', async () => {
    const test = fixture({ workspace: null });

    await expect(
      test.caller.refreshHostedWorkspacePullRequest({ workspaceId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rechecks organization access before refreshing', async () => {
    mocks.hasOrganizationAccess.mockResolvedValueOnce(false);
    const test = fixture({ workspace: workspace({ organizationId: 'org-1' }) });

    await expect(
      test.caller.refreshHostedWorkspacePullRequest({ workspaceId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed workspace id before any backend call', async () => {
    const test = fixture();

    await expect(
      test.caller.refreshHostedWorkspacePullRequest({ workspaceId: 'not-a-workspace' } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the shared strict refresh request and result contracts', () => {
    expect(
      hostedWorkspacePullRequestRefreshRequestSchema.safeParse({
        workspaceId,
        userId,
        organizationId: null,
      }).success
    ).toBe(true);
    expect(
      hostedWorkspacePullRequestRefreshRequestSchema.safeParse({
        workspaceId,
        userId,
        organizationId: null,
        extra: true,
      }).success
    ).toBe(false);
    expect(
      hostedWorkspacePullRequestRefreshResultSchema.safeParse({
        status: 'no_integration',
        retryAt: null,
      }).success
    ).toBe(true);
    expect(
      hostedWorkspacePullRequestRefreshResultSchema.safeParse({
        status: 'no_integration',
        retryAt: '',
      }).success
    ).toBe(false);
  });
});
