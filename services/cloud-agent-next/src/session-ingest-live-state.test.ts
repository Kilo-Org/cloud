import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudAgentLiveStateIdentity } from '@kilocode/session-ingest-contracts';
import { STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE } from '@kilocode/sts-contracts';
import {
  publishCloudAgentLiveState,
  type LiveStatePublishEnv,
} from './session-ingest-live-state.js';

const identity: CloudAgentLiveStateIdentity = {
  kiloUserId: 'user-1',
  kiloSessionId: 'ses_12345678901234567890123456',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  organizationId: null,
  worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
};

const mintRequests: { tokens: readonly { audience: string; scope: string }[] }[] = [];

function sts(outcome: 'issued' | 'denied' = 'issued') {
  return {
    async mintTokens(request: { tokens: readonly { audience: string; scope: string }[] }): Promise<{
      status: 'ok';
      tokens: (
        | {
            status: 'issued';
            audience: string;
            scope: string;
            token: string;
            jti: string;
            expiresAt: number;
          }
        | { status: 'denied'; audience: string; scope: string; reason: 'scope_not_allowed' }
      )[];
    }> {
      mintRequests.push(request);
      return {
        status: 'ok',
        tokens: request.tokens.map(entry =>
          outcome === 'denied'
            ? {
                status: 'denied' as const,
                audience: entry.audience,
                scope: entry.scope,
                reason: 'scope_not_allowed' as const,
              }
            : {
                status: 'issued' as const,
                audience: entry.audience,
                scope: entry.scope,
                token: 'test-live-state-token',
                jti: 'test-live-state-jti',
                expiresAt: Math.floor(Date.now() / 1000) + 600,
              }
        ),
      };
    },
  };
}

function env(overrides: Partial<LiveStatePublishEnv> = {}): LiveStatePublishEnv {
  return {
    KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
    STS: sts() as unknown as LiveStatePublishEnv['STS'],
    ...overrides,
  };
}

describe('publishCloudAgentLiveState', () => {
  beforeEach(() => {
    mintRequests.length = 0;
  });

  it('sends one bounded POST with the STS workload token and the registration identity', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await publishCloudAgentLiveState(env(), undefined, {
        identity,
        update: {
          kind: 'sandbox-status',
          cloudAgentSessionId: identity.cloudAgentSessionId,
          worktreeId: identity.worktreeId,
          sandbox: { status: 'active', observedAt: 1 },
        },
      });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ingest.example.com/internal/cloud-agent/live-state');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer test-live-state-token',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      version: 1,
      identity,
      update: {
        kind: 'sandbox-status',
        cloudAgentSessionId: identity.cloudAgentSessionId,
        worktreeId: identity.worktreeId,
        sandbox: { status: 'active', observedAt: 1 },
      },
    });
    // The publisher asks for this route's one workload scope and audience, not a shared key.
    expect(mintRequests).toEqual([
      {
        tokens: [
          {
            audience: STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE.audience,
            scope: STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE.scope,
          },
        ],
      },
    ]);
  });

  it('converts the local Docker alias to the loopback origin for the host', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await publishCloudAgentLiveState(
        env({ KILO_SESSION_INGEST_URL: 'http://host.docker.internal:8821' }),
        undefined,
        {
          identity,
          update: { kind: 'wakeup', cloudAgentSessionId: identity.cloudAgentSessionId },
        }
      );
    } finally {
      vi.unstubAllGlobals();
    }

    const [sentInput] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const sent = new URL(sentInput);
    expect(sent.hostname).not.toBe('host.docker.internal');
    expect(sent.protocol).toBe('http:');
    expect(sent.port).toBe('8821');
    expect(sent.pathname).toBe('/internal/cloud-agent/live-state');
  });

  it('drops an oversized frame before the request', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(
        publishCloudAgentLiveState(env(), undefined, {
          identity,
          update: {
            kind: 'sandbox-status',
            cloudAgentSessionId: identity.cloudAgentSessionId,
            worktreeId: null,
            sandbox: { blob: 'x'.repeat(40_000) },
          },
        })
      ).rejects.toThrow('too_large');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails without an STS binding instead of sending an unauthenticated frame', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(
        publishCloudAgentLiveState(env({ STS: undefined }), undefined, {
          identity,
          update: { kind: 'wakeup', cloudAgentSessionId: identity.cloudAgentSessionId },
        })
      ).rejects.toThrow('sts_binding_missing');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not send when STS denies the scope', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(
        publishCloudAgentLiveState(
          env({ STS: sts('denied') as unknown as LiveStatePublishEnv['STS'] }),
          undefined,
          {
            identity,
            update: { kind: 'wakeup', cloudAgentSessionId: identity.cloudAgentSessionId },
          }
        )
      ).rejects.toThrow('token_denied');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not send when STS is unavailable', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(
        publishCloudAgentLiveState(
          env({
            STS: {
              async mintTokens() {
                return { status: 'unavailable', retryAfterSeconds: 1 };
              },
            } as unknown as LiveStatePublishEnv['STS'],
          }),
          undefined,
          {
            identity,
            update: { kind: 'wakeup', cloudAgentSessionId: identity.cloudAgentSessionId },
          }
        )
      ).rejects.toThrow('token_unavailable');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails on a refused publication', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(null, { status: 403 })
      )
    );
    try {
      await expect(
        publishCloudAgentLiveState(env(), undefined, {
          identity,
          update: { kind: 'roster', cloudAgentSessionId: identity.cloudAgentSessionId },
        })
      ).rejects.toThrow('refused');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
