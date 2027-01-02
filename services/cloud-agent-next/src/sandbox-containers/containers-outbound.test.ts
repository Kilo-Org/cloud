import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      public ctx: unknown,
      public env: unknown
    ) {}
  },
}));
vi.mock('../sandbox-outbound.js', () => ({
  handleManagedScmOutbound: vi.fn(async () => new Response('forwarded')),
}));

import { handleManagedScmOutbound } from '../sandbox-outbound.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import { encodeCloudflareProviderRef } from '../sandbox-control/provider-ref.js';
import {
  CLOUD_WAKEUP_CAPABILITY,
  CLOUD_WAKEUP_HEADER,
  CLOUD_WAKEUP_STATE_CAPABILITY,
  CLOUD_WAKEUP_STATE_HEADER,
} from '../shared/cloud-wakeup.js';
import {
  FRESH_ALLOCATION_HEADER,
  FRESH_ALLOCATION_VERSION,
  KILO_CLI_VERSION_HEADER,
  REVIEW_BASE_BRANCH_HEADER,
  REVIEW_BASE_BRANCH_VERSION,
  REVIEW_EXPECTED_HEAD_HEADER,
  REVIEW_EXPECTED_HEAD_VERSION,
  REVIEW_PUBLICATION_HEADER,
  REVIEW_PUBLICATION_VERSION,
  RUNTIME_HARNESS_HEADER,
  RUNTIME_INSTRUCTIONS_HEADER,
  RUNTIME_INSTRUCTIONS_VERSION,
  RUNTIME_WEB_SEARCH_HEADER,
  RUNTIME_WEB_SEARCH_VERSION,
  WORKSPACE_CONFIGURATION_HEADER,
  WORKSPACE_CONFIGURATION_VERSION,
  WORKTREE_RUNTIME_HEADER,
  WORKTREE_RUNTIME_VERSION,
  WRAPPER_VERSION_HEADER,
} from '../shared/control-plane-runtime-contract.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { builderSandboxId } from '../environment-build/builder-identity.js';
import { logger } from '../logger.js';
import {
  ContainersOutbound,
  type ContainersOutboundEnv,
  type ContainersOutboundProps,
} from './containers-outbound.js';
import { CONTAINER_EGRESS_WEBSOCKET_ATTEMPT_LOG_TAG } from './containers-outbound-diagnostics.js';
import {
  RUNTIME_PROXY_ORIGIN_HEADER,
  runtimeProxyOriginProof,
} from '../runtime-credential-proxy-origin.js';
import {
  ISOLATED_INFERENCE_TIMEOUT_MS,
  ISOLATED_OUTBOUND_TIMEOUT_MS,
  ISOLATED_REJECTED_RESPONSE_MAX_BYTES,
  ISOLATED_REJECTED_RESPONSE_TIMEOUT_MS,
  ISOLATED_SESSION_SYNC_TIMEOUT_MS,
} from './isolated-repository-outbound.js';

function outbound(props: ContainersOutboundProps, env: Partial<ContainersOutboundEnv> = {}) {
  return new ContainersOutbound(
    { props } as ExecutionContext<ContainersOutboundProps>,
    env as ContainersOutboundEnv
  );
}

const sentry = {
  CLOUD_AGENT_SENTRY_DSN: 'https://0123456789abcdef@o123.ingest.sentry.io/456',
  CLOUD_AGENT_SENTRY_ENVIRONMENT: 'production',
};

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('isolated repository egress boundary', () => {
  const sandboxId = `sbx-${'2'.repeat(48)}`;
  const workerUrl = 'https://worker.test';
  const props: ContainersOutboundProps = {
    containerId: 'isolated-test',
    credentialTarget: 'sandbox',
    allocationRef: encodeCloudflareProviderRef({
      sandboxId,
      instanceId: 'test-allocation',
      containment: true,
    }),
    egressAllowlist: [],
    isolatedReadOnlyRepository: 'Owner/Repo',
  };
  const gitCredential = `Basic ${btoa(`x-access-token:${createControlPlaneCredential(sandboxId, 'github')}`)}`;
  const runtimeHandle =
    Buffer.from(JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })).toString(
      'base64url'
    ) + '.fixture.signature';
  const wrapperAuthorization = ['Bearer', 'wrapper-grant'].join(' ');
  const runtimeAuthorization = ['Bearer', runtimeHandle].join(' ');

  async function forwardedTraceHeaders(input: Record<string, string>): Promise<Headers[]> {
    const managed = outbound(props, { WORKER_URL: workerUrl });
    await managed.fetch(
      new Request('https://github.com/owner/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: gitCredential, ...input },
      })
    );
    const managedCalls = vi.mocked(handleManagedScmOutbound).mock.calls;
    const managedHeaders = managedCalls[managedCalls.length - 1]?.[0].headers;
    expect(managedHeaders).toBeDefined();

    const sessionSync = vi.fn(async (_request: Request) => new Response('synced'));
    const worker = outbound(props, {
      WORKER_URL: workerUrl,
      NEXTAUTH_SECRET: 'origin-test-secret',
      SESSION_SYNC: { fetch: sessionSync },
    } as unknown as Partial<ContainersOutboundEnv>);
    await worker.fetch(
      new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic/batches', {
        method: 'POST',
        headers: { Authorization: runtimeAuthorization, ...input },
      })
    );
    const sessionSyncHeaders = (sessionSync.mock.calls[0]?.[0] as Request | undefined)?.headers;
    expect(sessionSyncHeaders).toBeDefined();
    return [managedHeaders as Headers, sessionSyncHeaders as Headers];
  }

  it('propagates validated W3C trace context through managed GitHub and Session Sync forwarding', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const headers = await forwardedTraceHeaders({
      traceparent,
      tracestate: 'vendor=value',
      'X-Forwarded-Host': 'unapproved.test',
    });
    for (const forwarded of headers) {
      expect(forwarded.get('traceparent')).toBe(traceparent);
      expect(forwarded.get('tracestate')).toBe('vendor=value');
      expect(forwarded.has('X-Forwarded-Host')).toBe(false);
    }
    expect(headers[1]?.has(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(true);
  });

  it('forwards Session Sync receipt reads and rejects invalid session ids', async () => {
    const sessionSync = vi.fn(async (_request: Request) => new Response('receipt'));
    const worker = outbound(props, {
      WORKER_URL: workerUrl,
      SESSION_SYNC: { fetch: sessionSync },
    } as unknown as Partial<ContainersOutboundEnv>);
    const receipt = await worker.fetch(
      new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic', {
        headers: { Authorization: runtimeAuthorization },
      })
    );
    expect(receipt.status).toBe(200);
    expect(await receipt.text()).toBe('receipt');

    for (const path of ['/v1/sessions/session_synthetic', `/v1/sessions/ses_${'a'.repeat(253)}`]) {
      const denied = await worker.fetch(
        new Request(`https://session-sync.kiloapps.io${path}`, {
          method: 'PUT',
          headers: { Authorization: runtimeAuthorization },
        })
      );
      expect(denied.status, path).toBe(403);
    }
    expect(sessionSync).toHaveBeenCalledTimes(1);
  });

  it('drops both trace headers when traceparent is malformed', async () => {
    const headers = await forwardedTraceHeaders({
      traceparent: '00-not-a-trace-parent',
      tracestate: 'vendor=value',
    });
    for (const forwarded of headers) {
      expect(forwarded.has('traceparent')).toBe(false);
      expect(forwarded.has('tracestate')).toBe(false);
    }
  });

  it.each([
    ['empty', ''],
    ['oversized', 'a'.repeat(513)],
  ])(
    'drops only %s tracestate while preserving a valid traceparent',
    async (_label, tracestate) => {
      const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      const headers = await forwardedTraceHeaders({ traceparent, tracestate });
      for (const forwarded of headers) {
        expect(forwarded.get('traceparent')).toBe(traceparent);
        expect(forwarded.has('tracestate')).toBe(false);
      }
    }
  );

  it('challenges the exact repository locally without any anonymous upstream', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const response = await worker.fetch(
      new Request('https://github.com/owner/repo.git/info/refs?service=git-upload-pack')
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('Basic');
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', 'https://github.com/owner/repo.git/info/refs?service=git-upload-pack'],
    ['POST', 'https://github.com/Owner/Repo.git/git-upload-pack'],
  ])('requires managed read-only redemption for %s Git upload-pack', async (method, url) => {
    const response = await outbound(props).fetch(
      new Request(url, {
        method,
        headers: {
          Authorization: gitCredential,
          'Content-Type': 'application/x-git-upload-pack-request',
          'X-HTTP-Method-Override': 'DELETE',
        },
        ...(method === 'POST' ? { body: 'synthetic git request' } : {}),
      })
    );
    expect(response.ok).toBe(true);
    expect(handleManagedScmOutbound).toHaveBeenCalledWith(expect.any(Request), expect.anything(), {
      containerId: props.containerId,
      credentialTarget: 'sandbox',
      requireReadOnlyGitHub: true,
      executionCtx: expect.anything(),
    });
    const forwarded = vi.mocked(handleManagedScmOutbound).mock.calls[0]?.[0];
    expect(forwarded?.headers.has('X-HTTP-Method-Override')).toBe(false);
    expect(forwarded?.redirect).toBe('manual');
  });

  it.each([
    ['GET', 'https://github.com/owner/other.git/info/refs?service=git-upload-pack'],
    ['GET', 'https://github.com/owner/repo.git/info/refs?service=git-receive-pack'],
    ['GET', 'https://github.com/owner/repo.git/info/refs?service=git-upload-pack&x=1'],
    ['GET', 'https://github.com/owner/repo/info/refs?service=git-upload-pack'],
    ['POST', 'https://github.com/owner/repo.git/git-receive-pack'],
    ['GET', 'https://raw.githubusercontent.com/owner/repo/main/README.md'],
    ['GET', 'https://api.github.com/repos/owner/repo'],
    ['POST', 'https://api.github.com/graphql'],
    ['GET', 'https://githuB.example/owner/repo.git/info/refs?service=git-upload-pack'],
    ['GET', 'http://github.com/owner/repo.git/info/refs?service=git-upload-pack'],
    ['GET', 'https://github.com:444/owner/repo.git/info/refs?service=git-upload-pack'],
    ['GET', 'https://gitlab.com/owner/repo.git/info/refs?service=git-upload-pack'],
    ['GET', 'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/models'],
    ['POST', 'https://worker.test/api/exa/search'],
    ['POST', 'https://worker.test/api/git-sign'],
    ['POST', 'https://worker.test/api/instance-management'],
    ['GET', 'https://worker.test/api/session/history/export'],
    ['GET', 'https://worker.test/sandbox-control/some-other-sandbox'],
    ['GET', 'https://worker.test/sandbox-transfer/any/allocation/id/artifacts/objects'],
    ['GET', 'https://o123.ingest.sentry.io/api/456/envelope/'],
  ])('denies %s %s without invoking any forwarding path', async (method, url) => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await outbound(props, { WORKER_URL: workerUrl, ...sentry }).fetch(
      new Request(url, { method })
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it.each([
    { tools: [{ type: 'web_search' }] },
    { tools: [{ type: 'mcp', server_url: 'https://unapproved.test' }] },
    { plugins: [{ id: 'web' }] },
    { model: 'example/model:online' },
    {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://unapproved.test' } }],
        },
      ],
    },
  ])('rejects inference payloads that could delegate network access: %j', async extra => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await outbound(props, { WORKER_URL: workerUrl }).fetch(
      new Request(`${workerUrl}/api/openrouter/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtimeHandle}` },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'hello' }],
          ...extra,
        }),
      })
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards exact runtime artifact, wrapper control and model requests but stops redirects', async () => {
    const upstream = vi.fn(
      async (_request: Request) =>
        new Response(null, { status: 302, headers: { Location: 'https://unapproved.test/' } })
    );
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const requests = [
      new Request(`${workerUrl}/sandbox-artifacts/v1/objects/${'0'.repeat(64)}`, {
        headers: { Authorization: 'Bearer artifact-grant' },
      }),
      new Request(`${workerUrl}/sandbox-control/${sandboxId}`, {
        headers: { Authorization: 'Bearer wrapper-grant', Upgrade: 'websocket' },
      }),
      new Request(`${workerUrl}/api/openrouter/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${runtimeHandle}`,
          'X-Forwarded-Host': 'unapproved.test',
        },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'explain https://example.test' }],
          tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
        }),
      }),
    ];
    for (const request of requests) {
      const response = await worker.fetch(request);
      expect(response.status).toBe(403);
      expect(response.headers.has('Location')).toBe(false);
    }
    expect(upstream.mock.calls.map(([request]) => request.url)).toEqual([
      requests[0]?.url,
      requests[1]?.url,
      `${workerUrl}/api/isolated-repository-inference/chat/completions`,
    ]);
    expect(
      upstream.mock.calls.every(
        ([request]) => request.redirect === 'manual' && !request.headers.has('X-Forwarded-Host')
      )
    ).toBe(true);
    vi.mocked(handleManagedScmOutbound).mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { Location: 'https://github.com/owner/other.git/info/refs' },
      })
    );
    const git = await worker.fetch(
      new Request('https://github.com/owner/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: gitCredential },
      })
    );
    expect(git.status).toBe(403);
    expect(git.headers.has('Location')).toBe(false);
    expect(upstream).toHaveBeenCalledTimes(requests.length);
  });

  it('fails closed with corrupt isolated props', async () => {
    const worker = outbound({ ...props, egressAllowlist: ['app.test'] });
    const response = await worker.fetch(new Request('https://app.test/'));
    expect(response.status).toBe(502);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('preserves the wrapper capability negotiation only on the pinned control upgrade', async () => {
    const upstream = vi.fn(async (_request: Request) => new Response('accepted'));
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const wrapperHeaders = {
      Authorization: 'Bearer fixture-launch-credential',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      [WORKTREE_RUNTIME_HEADER]: WORKTREE_RUNTIME_VERSION,
      [WORKSPACE_CONFIGURATION_HEADER]: WORKSPACE_CONFIGURATION_VERSION,
      [FRESH_ALLOCATION_HEADER]: FRESH_ALLOCATION_VERSION,
      [RUNTIME_INSTRUCTIONS_HEADER]: RUNTIME_INSTRUCTIONS_VERSION,
      [RUNTIME_WEB_SEARCH_HEADER]: RUNTIME_WEB_SEARCH_VERSION,
      [REVIEW_PUBLICATION_HEADER]: REVIEW_PUBLICATION_VERSION,
      [REVIEW_EXPECTED_HEAD_HEADER]: REVIEW_EXPECTED_HEAD_VERSION,
      [REVIEW_BASE_BRANCH_HEADER]: REVIEW_BASE_BRANCH_VERSION,
      [CLOUD_WAKEUP_HEADER]: CLOUD_WAKEUP_CAPABILITY,
      [CLOUD_WAKEUP_STATE_HEADER]: CLOUD_WAKEUP_STATE_CAPABILITY,
      [RUNTIME_HARNESS_HEADER]: 'kilo2',
      [KILO_CLI_VERSION_HEADER]: '1.0.0',
      [WRAPPER_VERSION_HEADER]: '2.0.0',
    };
    const headers = { ...wrapperHeaders, 'X-Untrusted-Route': 'elsewhere' };
    const response = await worker.fetch(
      new Request(`${workerUrl}/sandbox-control/${sandboxId}`, { headers })
    );
    expect(response.ok).toBe(true);
    expect(upstream).toHaveBeenCalledOnce();
    const forwarded = upstream.mock.calls[0]?.[0];
    for (const [name, value] of Object.entries(wrapperHeaders)) {
      expect(forwarded?.headers.get(name)).toBe(value);
    }
    expect(forwarded?.headers.has('X-Untrusted-Route')).toBe(false);
    const wrongAllocation = await worker.fetch(
      new Request(`${workerUrl}/sandbox-control/other-allocation`, { headers })
    );
    expect(wrongAllocation.status).toBe(403);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('preserves session attribution headers and stable prompt prefix for isolated inference turns', async () => {
    const forwardedRequests: Request[] = [];
    const upstream = vi.fn(async (request: Request) => {
      forwardedRequests.push(request);
      return new Response('ok');
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const sendTurn = (prompt: string) =>
      worker.fetch(
        new Request(`${workerUrl}/api/openrouter/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${runtimeHandle}`,
            'Content-Type': 'application/json',
            'x-kilocode-taskid': 'task_stable',
            'x-kilo-session': 'session_stable',
            'x-session-id': 'fallback_session_stable',
            'x-session-affinity': 'affinity_stable',
            'x-claude-code-session-id': 'claude_session_stable',
            'x-kilo-request': `request_${prompt.replace(' ', '_')}`,
            'X-Forwarded-Host': 'unapproved.test',
            'X-Kilocode-OrganizationId': 'spoofed',
            'X-API-Key': 'secret',
            Cookie: 'session=secret',
          },
          body: JSON.stringify({
            model: 'anthropic/claude-sonnet-4.6',
            system: [
              {
                type: 'text',
                text: 'Stable system prefix',
                cache_control: { type: 'ephemeral' },
              },
            ],
            tools: [
              {
                name: 'read_file',
                description: 'Read a file',
                input_schema: { type: 'object' },
                cache_control: { type: 'ephemeral' },
              },
            ],
            messages: [{ role: 'user', content: prompt }],
          }),
        })
      );
    expect((await sendTurn('first turn')).status).toBe(200);
    expect((await sendTurn('second turn')).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
    const bodies: string[] = [];
    for (const forwarded of forwardedRequests) {
      expect(forwarded.headers.get('x-kilocode-taskid')).toBe('task_stable');
      expect(forwarded.headers.get('x-kilo-session')).toBe('session_stable');
      expect(forwarded.headers.get('x-session-id')).toBe('fallback_session_stable');
      expect(forwarded.headers.get('x-session-affinity')).toBe('affinity_stable');
      expect(forwarded.headers.get('x-claude-code-session-id')).toBe('claude_session_stable');
      for (const name of [
        'x-kilo-request',
        'x-forwarded-host',
        'x-kilocode-organizationid',
        'x-api-key',
        'cookie',
      ]) {
        expect(forwarded.headers.get(name)).toBeNull();
      }
      bodies.push(await forwarded.text());
    }
    const stablePrefix = (body: string) => {
      const boundary = body.indexOf(',"messages":');
      expect(boundary).toBeGreaterThan(0);
      return body.slice(0, boundary);
    };
    expect(stablePrefix(bodies[0]!)).toBe(stablePrefix(bodies[1]!));
    expect(stablePrefix(bodies[0]!)).toContain('"cache_control":{"type":"ephemeral"}');
    expect(bodies[0]).not.toBe(bodies[1]);
  });

  it('forwards top-level cache_control with byte-identical stable system and tool prefixes', async () => {
    const forwardedRequests: Request[] = [];
    const upstream = vi.fn(async (request: Request) => {
      forwardedRequests.push(request);
      return new Response('ok');
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const toolCacheControl = { type: 'ephemeral', ttl: '1h' };
    const topLevelCacheControl = { type: 'ephemeral', ttl: '1h' };
    const sendTurn = (prompt: string) =>
      worker.fetch(
        new Request(`${workerUrl}/api/openrouter/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${runtimeHandle}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'anthropic/claude-sonnet-4.6',
            system: [{ type: 'text', text: 'Stable system prefix' }],
            tools: [
              {
                name: 'read_file',
                description: 'Read a file',
                input_schema: { type: 'object' },
                cache_control: toolCacheControl,
              },
            ],
            messages: [{ role: 'user', content: prompt }],
            cache_control: topLevelCacheControl,
          }),
        })
      );
    expect((await sendTurn('first turn')).status).toBe(200);
    expect((await sendTurn('second turn')).status).toBe(200);
    expect(forwardedRequests).toHaveLength(2);
    const bodies = await Promise.all(forwardedRequests.map(request => request.text()));
    const boundary = bodies[0]!.indexOf(',"messages":');
    expect(boundary).toBeGreaterThan(0);
    const stablePrefix = (body: string) => body.slice(0, boundary);
    expect(stablePrefix(bodies[0]!)).toBe(stablePrefix(bodies[1]!));
    expect(stablePrefix(bodies[0]!)).toContain(
      '"system":[{"type":"text","text":"Stable system prefix"}]'
    );
    expect(stablePrefix(bodies[0]!)).toContain('"cache_control":{"type":"ephemeral","ttl":"1h"}');
    for (const body of bodies) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      expect(parsed.cache_control).toEqual(topLevelCacheControl);
      expect(parsed.tools).toEqual([
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object' },
          cache_control: toolCacheControl,
        },
      ]);
    }
    expect(bodies[0]).not.toBe(bodies[1]);
  });

  it.each(['chat/completions', 'responses'] as const)(
    'forwards prompt cache fields with byte-identical stable prefixes for isolated %s requests',
    async operation => {
      const forwardedRequests: Request[] = [];
      const upstream = vi.fn(async (request: Request) => {
        forwardedRequests.push(request);
        return new Response('ok');
      });
      vi.stubGlobal('fetch', upstream);
      const worker = outbound(props, { WORKER_URL: workerUrl });
      const toolCacheControl = { type: 'ephemeral', ttl: '1h' };
      const topLevelCacheControl = { type: 'ephemeral', ttl: '5m' };
      const promptCacheKey = 'session-derived-key-1234';
      const promptCacheRetention = '24h';
      const sendTurn = (prompt: string) =>
        worker.fetch(
          new Request(`${workerUrl}/api/openrouter/${operation}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${runtimeHandle}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: 'anthropic/claude-sonnet-4.6',
              system: [{ type: 'text', text: 'Stable system prefix' }],
              tools: [
                {
                  name: 'read_file',
                  description: 'Read a file',
                  input_schema: { type: 'object' },
                  cache_control: toolCacheControl,
                },
              ],
              prompt_cache_key: promptCacheKey,
              prompt_cache_retention: promptCacheRetention,
              cache_control: topLevelCacheControl,
              ...(operation === 'chat/completions'
                ? { messages: [{ role: 'user', content: prompt }] }
                : { input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }] }),
            }),
          })
        );
      expect((await sendTurn('first turn')).status).toBe(200);
      expect((await sendTurn('second turn')).status).toBe(200);
      expect(forwardedRequests).toHaveLength(2);
      const bodies = await Promise.all(forwardedRequests.map(request => request.text()));
      const boundary = bodies[0]!.indexOf(
        operation === 'chat/completions' ? ',"messages":' : ',"input":'
      );
      expect(boundary).toBeGreaterThan(0);
      const stablePrefix = (body: string) => body.slice(0, boundary);
      expect(stablePrefix(bodies[0]!)).toBe(stablePrefix(bodies[1]!));
      expect(stablePrefix(bodies[0]!)).toContain(
        '"system":[{"type":"text","text":"Stable system prefix"}]'
      );
      expect(stablePrefix(bodies[0]!)).toContain('"cache_control":{"type":"ephemeral","ttl":"1h"}');
      for (const body of bodies) {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        expect(parsed.prompt_cache_key).toBe(promptCacheKey);
        expect(parsed.prompt_cache_retention).toBe(promptCacheRetention);
        expect(parsed.cache_control).toEqual(topLevelCacheControl);
        expect(parsed.tools).toEqual([
          {
            name: 'read_file',
            description: 'Read a file',
            input_schema: { type: 'object' },
            cache_control: toolCacheControl,
          },
        ]);
      }
      expect(bodies[0]).not.toBe(bodies[1]);
    }
  );

  it.each([
    [{ prompt_cache_key: '' }],
    [{ prompt_cache_key: 'x'.repeat(65) }],
    [{ prompt_cache_key: 123 }],
    [{ prompt_cache_key: null }],
    [{ prompt_cache_key: [] }],
    [{ prompt_cache_key: {} }],
    [{ prompt_cache_retention: 'invalid' }],
    [{ prompt_cache_retention: '1h' }],
    [{ prompt_cache_retention: 24 }],
    [{ prompt_cache_retention: null }],
    [{ prompt_cache_retention: [] }],
    [{ prompt_cache_retention: {} }],
    [{ unknown_field: true }],
  ])('rejects malformed isolated prompt cache fields: %j', async fields => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await outbound(props, { WORKER_URL: workerUrl }).fetch(
      new Request(`${workerUrl}/api/openrouter/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtimeHandle}` },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'hello' }],
          ...fields,
        }),
      })
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    [{ type: 'persistent' }],
    [{ type: 'ephemeral', ttl: '2h' }],
    [{ type: 'ephemeral', unexpected: true }],
    ['ephemeral'],
    [null],
    [[]],
  ])('rejects malformed isolated top-level cache_control: %j', async cacheControl => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await outbound(props, { WORKER_URL: workerUrl }).fetch(
      new Request(`${workerUrl}/api/openrouter/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtimeHandle}` },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'hello' }],
          cache_control: cacheControl,
        }),
      })
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('propagates caller cancellation to rewritten inference requests without masking it as a 504', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('caller cancelled inference');
    let forwarded: Request | undefined;
    let markUpstreamCalled!: () => void;
    const upstreamCalled = new Promise<void>(resolve => {
      markUpstreamCalled = resolve;
    });
    const upstream = vi.fn((request: Request) => {
      forwarded = request;
      markUpstreamCalled();
      return new Promise<Response>((resolve, reject) => {
        const late = setTimeout(
          () => resolve(new Response('late upstream response')),
          ISOLATED_INFERENCE_TIMEOUT_MS + 1
        );
        const onAbort = () => {
          clearTimeout(late);
          reject(request.signal.reason);
        };
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener('abort', onAbort, { once: true });
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const pending = worker.fetch(
      new Request(`${workerUrl}/api/openrouter/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runtimeHandle}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'hello' }],
        }),
        signal: controller.signal,
      })
    );

    await upstreamCalled;
    expect(forwarded?.url).toBe(`${workerUrl}/api/isolated-repository-inference/chat/completions`);
    expect(forwarded?.signal.aborted).toBe(false);
    controller.abort(reason);
    const rejection = expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(ISOLATED_INFERENCE_TIMEOUT_MS + 1);
    await rejection;
    expect(forwarded?.signal.aborted).toBe(true);
  });

  it('rejects already-aborted isolated requests before any outbound dispatch', async () => {
    const controller = new AbortController();
    const reason = new Error('already aborted');
    controller.abort(reason);
    const upstream = vi.fn(async (_request: Request) => new Response('unexpected'));
    vi.stubGlobal('fetch', upstream);
    const sessionSync = vi.fn(async (_request: Request) => new Response('unexpected'));
    const worker = outbound(props, {
      WORKER_URL: workerUrl,
      SESSION_SYNC: { fetch: sessionSync },
    } as unknown as Partial<ContainersOutboundEnv>);

    await expect(
      worker.fetch(
        new Request(`${workerUrl}/api/openrouter/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${runtimeHandle}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'anthropic/claude-sonnet-4.6',
            messages: [{ role: 'user', content: 'hello' }],
          }),
          signal: controller.signal,
        })
      )
    ).rejects.toBe(reason);
    await expect(
      worker.fetch(
        new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic', {
          method: 'PUT',
          headers: { Authorization: `Bearer ${runtimeHandle}` },
          signal: controller.signal,
        })
      )
    ).rejects.toBe(reason);
    expect(upstream).not.toHaveBeenCalled();
    expect(sessionSync).not.toHaveBeenCalled();
  });

  it('returns 504 when outbound fetch never produces headers and cancels a late response body', async () => {
    vi.useFakeTimers();
    const canceled = vi.fn();
    let markUpstreamCalled!: () => void;
    const upstreamCalled = new Promise<void>(resolve => {
      markUpstreamCalled = resolve;
    });
    let forwarded: Request | undefined;
    const upstream = vi.fn((request: Request) => {
      forwarded = request;
      markUpstreamCalled();
      return new Promise<Response>(resolve => {
        setTimeout(() => {
          resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                cancel: canceled,
              })
            )
          );
        }, ISOLATED_OUTBOUND_TIMEOUT_MS + 1);
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const pending = worker.fetch(
      new Request(`${workerUrl}/api/openrouter/models`, {
        headers: { Authorization: `Bearer ${runtimeHandle}` },
      })
    );

    await upstreamCalled;
    await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS + 1);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(forwarded?.signal.aborted).toBe(true);
    expect((forwarded?.signal.reason as DOMException | undefined)?.name).toBe('TimeoutError');
    await Promise.resolve();
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('closes a late WebSocket upgrade response after outbound timeout', async () => {
    vi.useFakeTimers();
    const socket = { accept: vi.fn(), close: vi.fn() };
    let markUpstreamCalled!: () => void;
    const upstreamCalled = new Promise<void>(resolve => {
      markUpstreamCalled = resolve;
    });
    const upstream = vi.fn((_request: Request) => {
      markUpstreamCalled();
      return new Promise<Response>(resolve => {
        setTimeout(() => {
          resolve({
            status: 101,
            webSocket: socket,
            body: null,
          } as unknown as Response);
        }, ISOLATED_OUTBOUND_TIMEOUT_MS + 1);
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const pending = worker.fetch(
      new Request(`${workerUrl}/sandbox-control/${sandboxId}`, {
        headers: {
          Authorization: wrapperAuthorization,
          Upgrade: 'websocket',
        },
      })
    );

    await upstreamCalled;
    await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS + 1);
    const response = await pending;
    expect(response.status).toBe(504);
    await Promise.resolve();
    expect(socket.accept).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it('closes a late WebSocket upgrade response after caller abort', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const socket = { accept: vi.fn(), close: vi.fn() };
    let markUpstreamCalled!: () => void;
    const upstreamCalled = new Promise<void>(resolve => {
      markUpstreamCalled = resolve;
    });
    const upstream = vi.fn((_request: Request) => {
      markUpstreamCalled();
      return new Promise<Response>(resolve => {
        setTimeout(() => {
          resolve({
            status: 101,
            webSocket: socket,
            body: null,
          } as unknown as Response);
        }, ISOLATED_OUTBOUND_TIMEOUT_MS);
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const pending = worker.fetch(
      new Request(`${workerUrl}/sandbox-control/${sandboxId}`, {
        headers: {
          Authorization: wrapperAuthorization,
          Upgrade: 'websocket',
        },
        signal: controller.signal,
      })
    );

    await upstreamCalled;
    const reason = new Error('caller cancelled upgrade');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS);
    expect(socket.accept).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it('returns 504 when Session Sync never produces headers and cancels a late response body', async () => {
    vi.useFakeTimers();
    const canceled = vi.fn();
    const originEnv = { WORKER_URL: workerUrl, NEXTAUTH_SECRET: 'origin-test-secret' };
    let markSessionSyncCalled!: () => void;
    const sessionSyncCalled = new Promise<void>(resolve => {
      markSessionSyncCalled = resolve;
    });
    let forwardedRequest: Request | undefined;
    const sessionSync = vi.fn((request: Request) => {
      forwardedRequest = request;
      markSessionSyncCalled();
      return new Promise<Response>(resolve => {
        setTimeout(() => {
          resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                cancel: canceled,
              })
            )
          );
        }, ISOLATED_SESSION_SYNC_TIMEOUT_MS + 1);
      });
    });
    const worker = outbound(props, {
      ...originEnv,
      SESSION_SYNC: { fetch: sessionSync },
    } as unknown as Partial<ContainersOutboundEnv>);
    const pending = worker.fetch(
      new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${runtimeHandle}` },
      })
    );

    await sessionSyncCalled;
    const forwarded = sessionSync.mock.calls[0]?.[0];
    expect(forwarded?.headers.get(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(
      await runtimeProxyOriginProof(originEnv, props.containerId)
    );
    await vi.advanceTimersByTimeAsync(ISOLATED_SESSION_SYNC_TIMEOUT_MS + 1);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(forwardedRequest?.signal.aborted).toBe(true);
    expect((forwardedRequest?.signal.reason as DOMException | undefined)?.name).toBe(
      'TimeoutError'
    );
    await Promise.resolve();
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(sessionSync).toHaveBeenCalledOnce();
  });

  it('times out blackholed inference upstreams with 504 and aborts the upstream signal', async () => {
    vi.useFakeTimers();
    const canceled = vi.fn();
    let forwarded: Request | undefined;
    let markUpstreamCalled!: () => void;
    const upstreamCalled = new Promise<void>(resolve => {
      markUpstreamCalled = resolve;
    });
    const upstream = vi.fn((request: Request) => {
      forwarded = request;
      markUpstreamCalled();
      return new Promise<Response>(resolve => {
        setTimeout(() => {
          resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                cancel: canceled,
              })
            )
          );
        }, ISOLATED_INFERENCE_TIMEOUT_MS + 1);
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const pending = worker.fetch(
      new Request(`${workerUrl}/api/openrouter/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: runtimeAuthorization,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
    );

    await upstreamCalled;
    await vi.advanceTimersByTimeAsync(ISOLATED_INFERENCE_TIMEOUT_MS - 1);
    expect(forwarded?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(forwarded?.signal.aborted).toBe(true);
    expect((forwarded?.signal.reason as DOMException | undefined)?.name).toBe('TimeoutError');
    await Promise.resolve();
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('clears the inference header timeout after headers while keeping caller abort wired to SSE', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let forwarded: Request | undefined;
    const chunk = new TextEncoder().encode('event: message\ndata: {"delta":"ok"}\n\n');
    const upstream = vi.fn((request: Request) => {
      forwarded = request;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      );
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const response = await worker.fetch(
      new Request(`${workerUrl}/api/openrouter/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runtimeHandle}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4.6',
          messages: [{ role: 'user', content: 'hello' }],
        }),
        signal: controller.signal,
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(forwarded?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(ISOLATED_INFERENCE_TIMEOUT_MS + 1);
    expect(forwarded?.signal.aborted).toBe(false);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"delta":"ok"');
    controller.abort(new Error('caller stopped streaming'));
    expect(forwarded?.signal.aborted).toBe(true);
    await reader.cancel();
  });

  it('does not leak an unhandled rejection when a timed-out upstream fetch rejects late', async () => {
    vi.useFakeTimers();
    let markUpstreamCalled!: () => void;
    const upstreamCalled = new Promise<void>(resolve => {
      markUpstreamCalled = resolve;
    });
    const upstream = vi.fn((_request: Request) => {
      markUpstreamCalled();
      return new Promise<Response>((_, reject) => {
        setTimeout(
          () => reject(new Error('late upstream failure')),
          ISOLATED_OUTBOUND_TIMEOUT_MS + 1
        );
      });
    });
    vi.stubGlobal('fetch', upstream);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const worker = outbound(props, { WORKER_URL: workerUrl });
      const pending = worker.fetch(
        new Request(`${workerUrl}/api/openrouter/models`, {
          headers: { Authorization: `Bearer ${runtimeHandle}` },
        })
      );
      await upstreamCalled;
      await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS + 1);
      const response = await pending;
      expect(response.status).toBe(504);
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  const streamingRequest = (
    url: string,
    init: RequestInit & { headers?: HeadersInit } = {},
    withAuthorization = true
  ): { request: Request; canceled: ReturnType<typeof vi.fn> } => {
    const canceled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      cancel: canceled,
    });
    const request = new Request(url, {
      method: 'POST',
      ...init,
      body,
      duplex: 'half',
      headers: {
        ...(withAuthorization ? { Authorization: runtimeAuthorization } : {}),
        'Content-Type': 'application/json',
        ...init.headers,
      },
    } as RequestInit);
    return { request, canceled };
  };

  const expectRequestCanceled = async (canceled: ReturnType<typeof vi.fn>) => {
    // Reconstructing a Request wraps its body stream, so cancellation can propagate on a later tick.
    for (let attempt = 0; attempt < 20 && canceled.mock.calls.length === 0; attempt++) {
      await new Promise<void>(resolve => process.nextTick(resolve));
    }
    expect(canceled).toHaveBeenCalledTimes(1);
  };

  it('cancels unread request bodies on early policy, credential and binding rejections', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });

    const denied = streamingRequest('https://github.com/owner/other.git/git-upload-pack');
    expect((await worker.fetch(denied.request)).status).toBe(403);
    const challenge = streamingRequest(
      'https://github.com/owner/repo.git/git-upload-pack',
      { headers: { 'Content-Type': 'application/x-git-upload-pack-request' } },
      false
    );
    expect((await worker.fetch(challenge.request)).status).toBe(401);
    const missingBinding = streamingRequest(
      'https://session-sync.kiloapps.io/v1/sessions/ses_synthetic',
      { method: 'PUT' }
    );
    expect((await worker.fetch(missingBinding.request)).status).toBe(503);
    const inferenceType = streamingRequest(`${workerUrl}/api/openrouter/chat/completions`, {
      headers: { 'Content-Type': 'text/plain' },
    });
    expect((await worker.fetch(inferenceType.request)).status).toBe(403);
    const inferenceEncoding = streamingRequest(`${workerUrl}/api/openrouter/chat/completions`, {
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    });
    expect((await worker.fetch(inferenceEncoding.request)).status).toBe(403);

    await expectRequestCanceled(denied.canceled);
    await expectRequestCanceled(challenge.canceled);
    await expectRequestCanceled(missingBinding.canceled);
    await expectRequestCanceled(inferenceType.canceled);
    await expectRequestCanceled(inferenceEncoding.canceled);
    expect(upstream).not.toHaveBeenCalled();

    vi.mocked(handleManagedScmOutbound).mockResolvedValueOnce(
      new Response('managed rejection', { status: 403 })
    );
    const managed = streamingRequest('https://github.com/owner/repo.git/git-upload-pack', {
      headers: { 'Content-Type': 'application/x-git-upload-pack-request' },
    });
    expect((await worker.fetch(managed.request)).status).toBe(403);
    await expectRequestCanceled(managed.canceled);
  });

  it('cancels unread request bodies on disallowed redirects, timeouts and upstream rejections', async () => {
    const redirect = vi.fn(
      async (_request: Request) =>
        new Response(null, { status: 302, headers: { Location: 'https://unapproved.test/' } })
    );
    vi.stubGlobal('fetch', redirect);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const rejectedRedirect = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    expect((await worker.fetch(rejectedRedirect.request)).status).toBe(403);
    await expectRequestCanceled(rejectedRedirect.canceled);

    vi.useFakeTimers();
    const pending = vi.fn((_request: Request) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', pending);
    const timedOut = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const timedOutResponse = worker.fetch(timedOut.request);
    await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS + 1);
    expect((await timedOutResponse).status).toBe(504);
    vi.useRealTimers();
    await expectRequestCanceled(timedOut.canceled);

    const rejecting = vi.fn(
      async (_request: Request) => new Response('upstream rejected', { status: 422 })
    );
    vi.stubGlobal('fetch', rejecting);
    const rejected = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const rejectedResponse = await worker.fetch(rejected.request);
    expect(rejectedResponse.status).toBe(422);
    expect(await rejectedResponse.text()).toBe('upstream rejected');
    await expectRequestCanceled(rejected.canceled);
  });

  it('aborts an active upload on upstream rejection after buffering the error response', async () => {
    let forwarded: Request | undefined;
    const upstream = vi.fn(async (request: Request) => {
      forwarded = request;
      // Lock the streaming request body as an active upload pump would.
      request.body?.getReader();
      return new Response('quota exceeded', {
        status: 429,
        headers: { 'Retry-After': '30', 'X-Error-Code': 'quota' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const { request, canceled } = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const response = await worker.fetch(request);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(response.headers.get('X-Error-Code')).toBe('quota');
    expect(await response.text()).toBe('quota exceeded');
    expect(forwarded?.signal.aborted).toBe(true);
    expect(canceled).not.toHaveBeenCalled();
  });

  it('aborts an active upload on a disallowed redirect', async () => {
    let forwarded: Request | undefined;
    const upstream = vi.fn(async (request: Request) => {
      forwarded = request;
      request.body?.getReader();
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://unapproved.test/' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const { request, canceled } = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const response = await worker.fetch(request);
    expect(response.status).toBe(403);
    expect(response.headers.has('Location')).toBe(false);
    expect(forwarded?.signal.aborted).toBe(true);
    expect(canceled).not.toHaveBeenCalled();
  });

  it('aborts an active upload and returns the rejection when reading the error body fails', async () => {
    let forwarded: Request | undefined;
    const upstream = vi.fn(async (request: Request) => {
      forwarded = request;
      request.body?.getReader();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error('synthetic response reset'));
          },
        }),
        { status: 502, headers: { 'X-Error-Code': 'reset' } }
      );
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const { request, canceled } = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const response = await worker.fetch(request);
    expect(response.status).toBe(502);
    expect(response.headers.get('X-Error-Code')).toBe('reset');
    expect(await response.text()).toBe('');
    expect(forwarded?.signal.aborted).toBe(true);
    expect(canceled).not.toHaveBeenCalled();
  });

  it('bounds buffering a stalled rejection body before aborting an active upload', async () => {
    vi.useFakeTimers();
    let forwarded: Request | undefined;
    const readStarted = Promise.withResolvers<void>();
    const upstream = vi.fn(async (request: Request) => {
      forwarded = request;
      request.body?.getReader();
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull() {
              readStarted.resolve();
              return new Promise<never>(() => {});
            },
          },
          { highWaterMark: 0 }
        ),
        { status: 429 }
      );
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const { request, canceled } = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const pendingResponse = worker.fetch(request);
    await readStarted.promise;
    await vi.advanceTimersByTimeAsync(ISOLATED_REJECTED_RESPONSE_TIMEOUT_MS + 1);
    const response = await pendingResponse;
    expect(response.status).toBe(429);
    expect(forwarded?.signal.aborted).toBe(true);
    expect(canceled).not.toHaveBeenCalled();
  });

  it('propagates caller cancellation while buffering a stalled rejection body', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('caller cancelled rejection cleanup');
    let forwarded: Request | undefined;
    const readStarted = Promise.withResolvers<void>();
    const upstream = vi.fn(async (request: Request) => {
      forwarded = request;
      request.body?.getReader();
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull() {
              readStarted.resolve();
              return new Promise<never>(() => {});
            },
          },
          { highWaterMark: 0 }
        ),
        { status: 429 }
      );
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const { request } = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
      signal: controller.signal,
    });
    const pending = worker.fetch(request);
    const rejection = expect(pending).rejects.toBe(reason);
    await readStarted.promise;
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(ISOLATED_REJECTED_RESPONSE_TIMEOUT_MS + 1);
    await rejection;
    expect(forwarded?.signal.aborted).toBe(true);
  });

  it('bounds buffering an oversized rejection body before aborting an active upload', async () => {
    let forwarded: Request | undefined;
    const upstream = vi.fn(async (request: Request) => {
      forwarded = request;
      request.body?.getReader();
      return new Response(new Uint8Array(ISOLATED_REJECTED_RESPONSE_MAX_BYTES + 1), {
        status: 429,
      });
    });
    vi.stubGlobal('fetch', upstream);
    const worker = outbound(props, { WORKER_URL: workerUrl });
    const { request, canceled } = streamingRequest(`${workerUrl}/api/session`, {
      headers: { Authorization: `Bearer ${runtimeHandle}` },
    });
    const response = await worker.fetch(request);
    expect(response.status).toBe(429);
    expect(forwarded?.signal.aborted).toBe(true);
    expect(canceled).not.toHaveBeenCalled();
  });

  it('aborts an active managed upload on rejection after buffering the error response', async () => {
    let forwarded: Request | undefined;
    vi.mocked(handleManagedScmOutbound).mockImplementationOnce(async request => {
      forwarded = request;
      request.body?.getReader();
      return new Response('quota exceeded', {
        status: 429,
        headers: { 'X-Error-Code': 'quota' },
      });
    });
    const worker = outbound(props);
    const { request, canceled } = streamingRequest(
      'https://github.com/owner/repo.git/git-upload-pack',
      { headers: { 'Content-Type': 'application/x-git-upload-pack-request' } }
    );
    const response = await worker.fetch(request);
    expect(response.status).toBe(429);
    expect(response.headers.get('X-Error-Code')).toBe('quota');
    expect(await response.text()).toBe('quota exceeded');
    expect(forwarded?.signal.aborted).toBe(true);
    expect(canceled).not.toHaveBeenCalled();
  });
});

function auditFixture() {
  const recordEgressRequest = vi.fn(async (_input: unknown) => undefined);
  const get = vi.fn(() => ({ recordEgressRequest }));
  const idFromString = vi.fn((id: string) => id);
  const env = {
    SANDBOX_CONTAINERS: {
      get,
      idFromString,
      idFromName: (id: string) => ({ toString: () => (id === 'ses-audit' ? 'container-1' : id) }),
    },
  } as unknown as ContainersOutboundEnv;
  const props = {
    containerId: 'container-1',
    allocationRef: 'allocation-1',
    egressAllowlist: ['example.com'],
    egressAudit: true,
    credentialTarget: 'sandbox' as const,
  };
  return { worker: outbound(props, env), props, env, recordEgressRequest, get, idFromString };
}

describe('ContainersOutbound egress enforcement', () => {
  it('denies a blocked destination before resolving a network secret', async () => {
    const { props, env, recordEgressRequest } = auditFixture();
    const resolveCredential = vi.fn();
    const sandboxControl = {
      getByName: () => ({ resolveCredential }),
    } as unknown as Cloudflare.Env['SANDBOX_CONTROL'];
    const alias = createControlPlaneCredential('ses-audit', 'secret');

    const response = await outbound(props, { ...env, SANDBOX_CONTROL: sandboxControl }).fetch(
      new Request('https://outside.test/', { headers: { authorization: `Bearer ${alias}` } })
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Egress destination disallowed');
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
    expect(recordEgressRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ hostname: 'outside.test', decision: 'denied' })
    );
  });

  it.each([true, false])(
    'commits both credential decisions in one audit call (available: %s)',
    async available => {
      const { props, env, recordEgressRequest } = auditFixture();
      const first = createControlPlaneCredential('ses-audit', 'secret');
      const second = createControlPlaneCredential('ses-audit', 'secret');
      const resolveCredential = async ({ credential }: { credential: string }) => ({
        type: 'network',
        key: credential === first ? 'FIRST' : 'SECOND',
        value: 'synthetic-upstream-value',
        allowedHosts: ['example.com'],
        locations: ['header'],
      });
      const sandboxControl = {
        getByName: () => ({ resolveCredential }),
      } as unknown as Cloudflare.Env['SANDBOX_CONTROL'];
      const upstream = vi.fn(async () => new Response('forwarded'));
      vi.stubGlobal('fetch', upstream);
      recordEgressRequest.mockImplementation(async () => {
        expect(upstream).not.toHaveBeenCalled();
        if (!available) throw new Error('Synthetic audit failure');
      });

      const response = await outbound(props, { ...env, SANDBOX_CONTROL: sandboxControl }).fetch(
        new Request('https://example.com/', { headers: { 'x-first': first, 'x-second': second } })
      );

      expect(response.status).toBe(available ? 200 : 502);
      expect(recordEgressRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          decision: 'allowed',
          credentialDecisions: [
            { credentialKey: 'FIRST', credentialDecision: 'substituted' },
            { credentialKey: 'SECOND', credentialDecision: 'substituted' },
          ],
        })
      );
      expect(JSON.stringify(recordEgressRequest.mock.calls)).not.toMatch(
        /kcp1\.|synthetic-upstream-value/
      );
      expect(upstream).toHaveBeenCalledTimes(available ? 1 : 0);
    }
  );
  it('forwards the sandbox target when resolving a network secret alias', async () => {
    const upstreamSecret = 'synthetic-upstream-value';
    const resolveCredential = vi.fn(async () => ({
      type: 'network',
      key: 'SERVICE_TOKEN',
      value: upstreamSecret,
      allowedHosts: ['api.example.com'],
      locations: ['header'],
    }));
    const getByName = vi.fn(() => ({ resolveCredential }));
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({
          toString: () => (id === 'ses-audit' ? 'container-1' : id),
        }),
      },
      SANDBOX_CONTROL: { getByName },
    } as unknown as ContainersOutboundEnv;
    const alias = createControlPlaneCredential('ses-audit', 'secret');
    let forwardedAuthorization: string | null = null;
    const upstream = vi.fn(async (request: Request) => {
      forwardedAuthorization = request.headers.get('authorization');
      return new Response('forwarded');
    });
    vi.stubGlobal('fetch', upstream);

    const response = await outbound(
      {
        containerId: 'container-1',
        egressAllowlist: ['api.example.com'],
        credentialTarget: 'sandbox',
      },
      env
    ).fetch(
      new Request('https://api.example.com/resource', {
        headers: { authorization: `Bearer ${alias}` },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('forwarded');
    expect(forwardedAuthorization).toBe(`Bearer ${upstreamSecret}`);
    expect(getByName).toHaveBeenCalledExactlyOnceWith('ses-audit');
    expect(resolveCredential).toHaveBeenCalledExactlyOnceWith({
      credential: alias,
      outboundContainerId: 'container-1',
      url: 'https://api.example.com/resource',
      method: 'GET',
    });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('resolves two distinct network secret aliases with one batched DO RPC', async () => {
    const first = createControlPlaneCredential('ses-audit', 'secret');
    const second = createControlPlaneCredential('ses-audit', 'secret');
    const resolveNetworkSecrets = vi.fn(
      async ({ credentials }: { credentials: readonly string[] }) =>
        credentials.map(credential => ({
          ok: true as const,
          result: {
            type: 'network',
            key: credential === first ? 'FIRST' : 'SECOND',
            value: credential === first ? 'synthetic-first' : 'synthetic-second',
            allowedHosts: ['api.example.com'],
            locations: ['header'],
          },
        }))
    );
    const resolveCredential = vi.fn();
    const getByName = vi.fn(() => ({ resolveNetworkSecrets, resolveCredential }));
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({
          toString: () => (id === 'ses-audit' ? 'container-1' : id),
        }),
      },
      SANDBOX_CONTROL: { getByName },
    } as unknown as ContainersOutboundEnv;
    let forwardedFirst: string | null = null;
    let forwardedSecond: string | null = null;
    const upstream = vi.fn(async (request: Request) => {
      forwardedFirst = request.headers.get('x-first');
      forwardedSecond = request.headers.get('x-second');
      return new Response('forwarded');
    });
    vi.stubGlobal('fetch', upstream);

    const response = await outbound(
      {
        containerId: 'container-1',
        egressAllowlist: ['api.example.com'],
        credentialTarget: 'sandbox',
      },
      env
    ).fetch(
      new Request('https://api.example.com/resource', {
        headers: { 'x-first': first, 'x-second': second },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('forwarded');
    expect(forwardedFirst).toBe('synthetic-first');
    expect(forwardedSecond).toBe('synthetic-second');
    expect(getByName).toHaveBeenCalledExactlyOnceWith('ses-audit');
    expect(resolveNetworkSecrets).toHaveBeenCalledExactlyOnceWith({
      credentials: [first, second],
      outboundContainerId: 'container-1',
      url: 'https://api.example.com/resource',
      method: 'GET',
    });
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('forwards the environment-build target when resolving a builder secret alias', async () => {
    const environmentId = '11111111-1111-4111-8111-111111111111';
    const physicalBuilderId = await builderSandboxId(environmentId);
    const upstreamSecret = 'synthetic-upstream-value';
    const resolveCredential = vi.fn(async () => ({
      type: 'network',
      key: 'SERVICE_TOKEN',
      value: upstreamSecret,
      allowedHosts: ['api.example.com'],
      locations: ['header'],
    }));
    const getByName = vi.fn(() => ({ resolveCredential }));
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({
          toString: () => (id === physicalBuilderId ? 'container-1' : id),
        }),
      },
      ENVIRONMENT_BUILD: { getByName },
    } as unknown as ContainersOutboundEnv;
    const alias = createControlPlaneCredential(builderCredentialScope(environmentId), 'secret');
    let forwardedAuthorization: string | null = null;
    const upstream = vi.fn(async (request: Request) => {
      forwardedAuthorization = request.headers.get('authorization');
      return new Response('forwarded');
    });
    vi.stubGlobal('fetch', upstream);

    const response = await outbound(
      {
        containerId: 'container-1',
        egressAllowlist: ['api.example.com'],
        credentialTarget: 'environment-build',
      },
      env
    ).fetch(
      new Request('https://api.example.com/resource', {
        headers: { authorization: `Bearer ${alias}` },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('forwarded');
    expect(forwardedAuthorization).toBe(`Bearer ${upstreamSecret}`);
    expect(getByName).toHaveBeenCalledExactlyOnceWith(environmentId);
    expect(resolveCredential).toHaveBeenCalledExactlyOnceWith({
      credential: alias,
      outboundContainerId: 'container-1',
      url: 'https://api.example.com/resource',
      method: 'GET',
    });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('reports a missing builder namespace as unavailable for a builder secret alias', async () => {
    const environmentId = '11111111-1111-4111-8111-111111111111';
    const physicalBuilderId = await builderSandboxId(environmentId);
    const env = {
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({
          toString: () => (id === physicalBuilderId ? 'container-1' : id),
        }),
      },
    } as unknown as ContainersOutboundEnv;
    const alias = createControlPlaneCredential(builderCredentialScope(environmentId), 'secret');
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);

    const response = await outbound(
      {
        containerId: 'container-1',
        egressAllowlist: ['api.example.com'],
        credentialTarget: 'environment-build',
      },
      env
    ).fetch(
      new Request('https://api.example.com/resource', {
        headers: { authorization: `Bearer ${alias}` },
      })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: 'network_secret_unavailable',
      retryable: false,
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'sandbox alias on environment-build',
      sandboxId: 'ses-audit',
      environmentId: undefined,
      credentialTarget: 'environment-build',
      error: 'network_secret_unknown',
    },
    {
      label: 'builder alias on sandbox',
      sandboxId: undefined,
      environmentId: '11111111-1111-4111-8111-111111111111',
      credentialTarget: 'sandbox',
      error: 'network_secret_build_scope_denied',
    },
  ] as const)(
    'denies a network secret alias for $label',
    async ({ sandboxId, environmentId, credentialTarget, error }) => {
      const resolveCredential = vi.fn();
      const sandboxGetByName = vi.fn(() => ({ resolveCredential }));
      const buildGetByName = vi.fn(() => ({ resolveCredential }));
      const physicalBuilderId =
        environmentId === undefined ? undefined : await builderSandboxId(environmentId);
      const containerLogicalId = physicalBuilderId ?? sandboxId ?? 'ses-audit';
      const env = {
        SANDBOX_CONTAINERS: {
          idFromName: (id: string) => ({
            toString: () => (id === containerLogicalId ? 'container-1' : id),
          }),
          idFromString: (id: string) => id,
          get: () => ({ outboundCredentialTarget: async () => 'sandbox' }),
        },
        SANDBOX_CONTROL: { getByName: sandboxGetByName },
        ENVIRONMENT_BUILD: { getByName: buildGetByName },
      } as unknown as ContainersOutboundEnv;
      const alias = createControlPlaneCredential(
        environmentId === undefined
          ? (sandboxId ?? 'ses-audit')
          : builderCredentialScope(environmentId),
        'secret'
      );
      const upstream = vi.fn();
      vi.stubGlobal('fetch', upstream);

      const response = await outbound(
        {
          containerId: 'container-1',
          egressAllowlist: ['api.example.com'],
          credentialTarget,
        },
        env
      ).fetch(
        new Request('https://api.example.com/resource', {
          headers: { authorization: `Bearer ${alias}` },
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error });
      expect(sandboxGetByName).not.toHaveBeenCalled();
      expect(buildGetByName).not.toHaveBeenCalled();
      expect(resolveCredential).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, false])(
    'does not write audit records when opted out: %s',
    async egressAudit => {
      const { env, recordEgressRequest, get } = auditFixture();
      await outbound(
        { containerId: 'container-1', egressAllowlist: ['example.com'], egressAudit },
        env
      ).fetch(new Request('https://example.com/'));
      await outbound({ containerId: 'container-1', egressAllowlist: [], egressAudit }, env).fetch(
        new Request('https://example.com/')
      );
      expect(recordEgressRequest).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['https://example.com/private?token=secret', 'allowed', 200, 443],
    ['http://evil.test/private?token=secret', 'denied', 403, 80],
    ['https://example.com:8443/private?token=secret', 'denied', 403, 8443],
  ])(
    'records %s before forwarding or returning a policy block',
    async (url, decision, status, port) => {
      const { worker, recordEgressRequest, get, idFromString } = auditFixture();
      recordEgressRequest.mockImplementationOnce(async () => {
        expect(handleManagedScmOutbound).not.toHaveBeenCalled();
      });
      const response = await worker.fetch(
        new Request(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer secret', 'x-api-key': 'secret' },
          body: 'secret-body',
        })
      );
      expect(response.status).toBe(status);
      expect(idFromString).toHaveBeenCalledWith('container-1');
      expect(get).toHaveBeenCalledTimes(1);
      expect(recordEgressRequest).toHaveBeenCalledWith({
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        allocationRef: 'allocation-1',
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        method: 'POST',
        hostname: new URL(url).hostname,
        protocol: new URL(url).protocol,
        port,
        decision,
      });
      expect(JSON.stringify(recordEgressRequest.mock.calls)).not.toContain('secret');
      expect(handleManagedScmOutbound).toHaveBeenCalledTimes(decision === 'allowed' ? 1 : 0);
    }
  );

  it('redacts URL userinfo as well as paths and queries from denied records', async () => {
    const { worker, recordEgressRequest } = auditFixture();
    const response = await worker.fetch({
      url: 'https://user:secret@example.com/private?token=secret',
      method: 'GET',
    } as Request);
    expect(response.status).toBe(403);
    expect(recordEgressRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        hostname: 'example.com',
        decision: 'denied',
      })
    );
    expect(JSON.stringify(recordEgressRequest.mock.calls)).not.toMatch(/secret|user|private|token/);
  });

  it.each([
    'https://outside.test/private?token=secret',
    'http://127.0.0.1/',
    'https://example.com:8443/',
  ])('audits unrestricted requests without imposing an allowlist: %s', async url => {
    const { props, env, recordEgressRequest } = auditFixture();
    const request = new Request(url, { headers: { Host: 'custom.test' } });
    recordEgressRequest.mockImplementationOnce(async () => {
      expect(handleManagedScmOutbound).not.toHaveBeenCalled();
    });
    const response = await outbound({ ...props, egressAllowlist: undefined }, env).fetch(request);
    expect(response.status).toBe(200);
    expect(recordEgressRequest).toHaveBeenCalledWith(
      expect.objectContaining({ hostname: new URL(url).hostname, decision: 'allowed' })
    );
    expect(JSON.stringify(recordEgressRequest.mock.calls)).not.toMatch(/secret|private|token/);
    expect(handleManagedScmOutbound).toHaveBeenCalledWith(expect.any(Request), env, {
      containerId: 'container-1',
      credentialTarget: 'sandbox',
      executionCtx: expect.objectContaining({ props: expect.anything() }),
    });
    const forwarded = vi.mocked(handleManagedScmOutbound).mock.calls[0]?.[0];
    expect(forwarded?.url).toBe(url);
    expect(forwarded?.redirect).toBe('manual');
    expect(forwarded?.headers.get('Host')).toBe('custom.test');
  });

  it('audits each destination when an audit-only redirect is reissued by the sandbox', async () => {
    const { props, env, recordEgressRequest } = auditFixture();
    const worker = outbound({ ...props, egressAllowlist: undefined }, env);
    const redirectResponse = new Response(null, {
      status: 302,
      headers: { Location: 'https://outside.test/redirected' },
    });
    const targetResponse = new Response('redirect target');
    vi.mocked(handleManagedScmOutbound)
      .mockResolvedValueOnce(redirectResponse)
      .mockResolvedValueOnce(targetResponse);
    recordEgressRequest
      .mockImplementationOnce(async () => {
        expect(handleManagedScmOutbound).not.toHaveBeenCalled();
      })
      .mockImplementationOnce(async () => {
        expect(handleManagedScmOutbound).toHaveBeenCalledTimes(1);
      });

    const request = new Request('https://example.com/start', { redirect: 'follow' });
    const response = await worker.fetch(request);
    expect(response).toBe(redirectResponse);
    expect(response.headers.get('Location')).toBe('https://outside.test/redirected');
    expect(handleManagedScmOutbound).toHaveBeenCalledTimes(1);
    expect(recordEgressRequest).toHaveBeenCalledTimes(1);

    const target = new URL(response.headers.get('Location') ?? '', request.url);
    expect(await worker.fetch(new Request(target, { redirect: 'follow' }))).toBe(targetResponse);
    expect(recordEgressRequest.mock.calls).toEqual([
      [expect.objectContaining({ hostname: 'example.com', decision: 'allowed' })],
      [expect.objectContaining({ hostname: 'outside.test', decision: 'allowed' })],
    ]);
    expect(handleManagedScmOutbound).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(handleManagedScmOutbound).mock.calls.map(([forwarded]) => ({
        url: forwarded.url,
        redirect: forwarded.redirect,
      }))
    ).toEqual([
      { url: 'https://example.com/start', redirect: 'manual' },
      { url: 'https://outside.test/redirected', redirect: 'manual' },
    ]);
  });

  it('fails closed after one retryable audit persistence error', async () => {
    const { worker, recordEgressRequest, get } = auditFixture();
    recordEgressRequest.mockRejectedValueOnce(
      Object.assign(new Error('temporary secret'), { retryable: true })
    );
    const response = await worker.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('Egress audit unavailable');
    expect(get).toHaveBeenCalledTimes(1);
    expect(recordEgressRequest).toHaveBeenCalledOnce();
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it.each([
    { url: 'https://example.com/', egressAllowlist: ['example.com'] },
    { url: 'https://evil.test/', egressAllowlist: ['example.com'] },
    { url: 'https://outside.test/', egressAllowlist: undefined },
  ])('fails closed after one retryable audit failure for %s', async ({ url, egressAllowlist }) => {
    const { props, env, recordEgressRequest } = auditFixture();
    recordEgressRequest.mockRejectedValue(Object.assign(new Error('secret'), { retryable: true }));
    const response = await outbound({ ...props, egressAllowlist }, env).fetch(new Request(url));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('Egress audit unavailable');
    expect(recordEgressRequest).toHaveBeenCalledOnce();
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('bounds stalled persistence and never forwards while storage is pending', async () => {
    vi.useFakeTimers();
    const { worker, recordEgressRequest } = auditFixture();
    recordEgressRequest.mockImplementationOnce(() => new Promise(() => {}));
    const pending = worker.fetch(new Request('https://example.com/'));
    await vi.advanceTimersByTimeAsync(5_000);
    const response = await pending;
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('Egress audit unavailable');
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it.each([{ allocationRef: undefined }, { allocationRef: '' }, { egressAudit: 'true' }])(
    'rejects incomplete or invalid trusted audit props: %j',
    async invalid => {
      const { props, env, recordEgressRequest } = auditFixture();
      const response = await outbound(
        { ...props, ...invalid } as ContainersOutboundProps,
        env
      ).fetch(new Request('https://example.com/'));
      expect(response.status).toBe(502);
      expect(handleManagedScmOutbound).not.toHaveBeenCalled();
      expect(recordEgressRequest).not.toHaveBeenCalled();
    }
  );

  it.each(['sandbox', 'environment-build'] as const)(
    'propagates a valid credential target %s to outbound SCM handling',
    async credentialTarget => {
      const { props, env } = auditFixture();
      await outbound({ ...props, egressAllowlist: undefined, credentialTarget }, env).fetch(
        new Request('https://example.com/')
      );
      expect(handleManagedScmOutbound).toHaveBeenCalledWith(expect.any(Request), env, {
        containerId: 'container-1',
        credentialTarget,
        executionCtx: expect.objectContaining({ props: expect.anything() }),
      });
    }
  );

  it.each(['builder', '', 'SANDBOX', null, 42])(
    'rejects invalid credential target %j before any outbound handling',
    async credentialTarget => {
      const { props, env, recordEgressRequest } = auditFixture();
      const response = await outbound(
        { ...props, credentialTarget } as unknown as ContainersOutboundProps,
        env
      ).fetch(new Request('https://example.com/'));
      expect(response.status).toBe(502);
      expect(handleManagedScmOutbound).not.toHaveBeenCalled();
      expect(recordEgressRequest).not.toHaveBeenCalled();
    }
  );

  it('does not enable auditing from sandbox-controlled headers', async () => {
    const { env, recordEgressRequest } = auditFixture();
    await outbound({ containerId: 'container-1', egressAllowlist: ['example.com'] }, env).fetch(
      new Request('https://example.com/', {
        headers: { 'x-egress-audit': 'true', 'x-allocation-ref': 'allocation-1' },
      })
    );
    expect(recordEgressRequest).not.toHaveBeenCalled();
  });

  it.each([undefined, ['example.com']])(
    'preserves streamed bodies and redirects while auditing with allowlist %j',
    async egressAllowlist => {
      const { props, env } = auditFixture();
      const worker = outbound({ ...props, egressAllowlist }, env);
      const responseBody = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('response-stream'));
          controller.close();
        },
      });
      const forwardedResponse = new Response(responseBody, {
        status: 302,
        headers: { Location: 'https://evil.test/' },
      });
      vi.mocked(handleManagedScmOutbound).mockResolvedValueOnce(forwardedResponse);
      const request = new Request('https://example.com/upload', {
        method: 'POST',
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('request-stream'));
            controller.close();
          },
        }),
        duplex: 'half',
      } as RequestInit);
      const response = await worker.fetch(request);
      const forwarded = vi.mocked(handleManagedScmOutbound).mock.calls[0]?.[0];
      expect(forwarded?.redirect).toBe('manual');
      expect(forwarded?.bodyUsed).toBe(false);
      expect(response).toBe(forwardedResponse);
      expect(response.bodyUsed).toBe(false);
      expect(await forwarded?.text()).toBe('request-stream');
      expect(await response.text()).toBe('response-stream');
    }
  );

  it.each([undefined, false])(
    'leaves unaudited unrestricted requests and credential handling unchanged: %s',
    async egressAudit => {
      const request = new Request('https://example.com:8443/', {
        redirect: 'follow',
        headers: { Host: 'custom.test', Authorization: 'Bearer kka1.opaque' },
      });
      await outbound({ containerId: 'container-1', egressAudit }).fetch(request);
      const forwarded = vi.mocked(handleManagedScmOutbound).mock.calls[0]?.[0];
      expect(forwarded).toBe(request);
      expect(forwarded?.redirect).toBe('follow');
      expect(handleManagedScmOutbound).toHaveBeenCalledWith(
        request,
        {},
        {
          containerId: 'container-1',
          executionCtx: expect.objectContaining({ props: expect.anything() }),
        }
      );
    }
  );

  it('sets manual redirects before forwarding allowed requests to the credential broker', async () => {
    const request = new Request('https://example.com/upload', {
      method: 'POST',
      headers: { Host: 'evil.test', Authorization: 'Bearer kka1.opaque' },
      body: 'body',
    });
    const response = await outbound({
      containerId: 'container-1',
      egressAllowlist: ['example.com'],
    }).fetch(request);
    expect(response.status).toBe(200);
    const forwarded = vi.mocked(handleManagedScmOutbound).mock.calls[0]?.[0];
    expect(forwarded?.redirect).toBe('manual');
    expect(forwarded?.headers.get('Host')).toBe('example.com');
    expect(forwarded?.headers.get('Authorization')).toBe('Bearer kka1.opaque');
    expect(await forwarded?.text()).toBe('body');
  });

  it.each([
    'https://evil.test/',
    'https://sub.example.com/',
    'https://example.com:8443/',
    'http://127.0.0.1/',
  ])('rejects disallowed destinations before credential redemption: %s', async url => {
    const response = await outbound({
      containerId: 'container-1',
      egressAllowlist: ['example.com'],
    }).fetch(
      new Request(url, { headers: { Host: 'example.com', Authorization: 'Bearer kka1.opaque' } })
    );
    expect(response.status).toBe(403);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('does not trust request headers or sandbox environment to extend an empty policy', async () => {
    const worker = new ContainersOutbound(
      {
        props: { containerId: 'container-1', egressAllowlist: [] },
      } as unknown as ExecutionContext<ContainersOutboundProps>,
      { EGRESS_ALLOWLIST: 'example.com' } as unknown as ContainersOutboundEnv
    );
    const response = await worker.fetch(
      new Request('https://example.com/', {
        headers: { 'x-egress-allowlist': 'example.com' },
      })
    );
    expect(response.status).toBe(403);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('allows only the trusted Sentry envelope endpoint without extending the pinned allowlist', async () => {
    const egressAllowlist: string[] = [];
    const request = new Request(
      'https://o123.ingest.sentry.io/api/456/envelope/?sentry_version=7&sentry_key=0123456789abcdef',
      { method: 'POST', headers: { Host: 'evil.test' }, body: 'envelope' }
    );

    const response = await outbound({ containerId: 'container-1', egressAllowlist }, sentry).fetch(
      request
    );

    expect(response.status).toBe(200);
    expect(egressAllowlist).toEqual([]);
    const forwarded = vi.mocked(handleManagedScmOutbound).mock.calls[0]?.[0];
    expect(forwarded?.url).toBe(request.url);
    expect(forwarded?.redirect).toBe('manual');
    expect(forwarded?.headers.get('Host')).toBe('o123.ingest.sentry.io');
    expect(await forwarded?.text()).toBe('envelope');
  });

  it.each([
    ['POST', 'https://o123.ingest.sentry.io/api/456/envelope/?sentry_key=secret', 'allowed', 200],
    ['GET', 'https://o123.ingest.sentry.io/api/456/envelope/?sentry_key=secret', 'denied', 403],
    ['POST', 'https://o123.ingest.sentry.io/api/123/envelope/?sentry_key=secret', 'denied', 403],
  ])('audits the final telemetry decision: %s %s', async (method, url, decision, status) => {
    const { props, env, recordEgressRequest } = auditFixture();
    recordEgressRequest.mockImplementationOnce(async () => {
      expect(handleManagedScmOutbound).not.toHaveBeenCalled();
    });

    const response = await outbound({ ...props, egressAllowlist: [] }, { ...env, ...sentry }).fetch(
      new Request(url, { method, headers: { Authorization: 'Bearer secret' } })
    );

    expect(response.status).toBe(status);
    expect(recordEgressRequest).toHaveBeenCalledOnce();
    expect(recordEgressRequest).toHaveBeenCalledWith(
      expect.objectContaining({ hostname: 'o123.ingest.sentry.io', method, decision })
    );
    expect(JSON.stringify(recordEgressRequest.mock.calls)).not.toMatch(
      /secret|envelope|sentry_key/
    );
    expect(handleManagedScmOutbound).toHaveBeenCalledTimes(decision === 'allowed' ? 1 : 0);
  });

  it('does not let trusted telemetry bypass audit persistence failures', async () => {
    const { props, env, recordEgressRequest } = auditFixture();
    recordEgressRequest.mockRejectedValue(Object.assign(new Error('secret'), { retryable: true }));

    const response = await outbound({ ...props, egressAllowlist: [] }, { ...env, ...sentry }).fetch(
      new Request('https://o123.ingest.sentry.io/api/456/envelope/', { method: 'POST' })
    );

    expect(response.status).toBe(502);
    expect(await response.text()).toBe('Egress audit unavailable');
    expect(recordEgressRequest).toHaveBeenCalledOnce();
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('derives the telemetry exception from the configured host and project', async () => {
    const worker = outbound(
      { containerId: 'container-1', egressAllowlist: [] },
      { CLOUD_AGENT_SENTRY_DSN: 'https://anotherkey@telemetry.example.com/789' }
    );
    const response = await worker.fetch(
      new Request('https://telemetry.example.com/api/789/envelope/', { method: 'POST' })
    );
    expect(response.status).toBe(200);
    const originalDestination = await worker.fetch(
      new Request('https://o123.ingest.sentry.io/api/456/envelope/', { method: 'POST' })
    );
    expect(originalDestination.status).toBe(403);
    expect(handleManagedScmOutbound).toHaveBeenCalledOnce();
  });

  it('rejects URL credentials on the trusted telemetry endpoint', async () => {
    const response = await outbound(
      { containerId: 'container-1', egressAllowlist: [] },
      sentry
    ).fetch({
      url: 'https://user:secret@o123.ingest.sentry.io/api/456/envelope/',
      method: 'POST',
    } as Request);

    expect(response.status).toBe(403);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', 'https://o123.ingest.sentry.io/api/456/envelope/'],
    ['PUT', 'https://o123.ingest.sentry.io/api/456/envelope/'],
    ['POST', 'http://o123.ingest.sentry.io/api/456/envelope/'],
    ['POST', 'https://o123.ingest.sentry.io:8443/api/456/envelope/'],
    ['POST', 'https://o124.ingest.sentry.io/api/456/envelope/'],
    ['POST', 'https://sub.o123.ingest.sentry.io/api/456/envelope/'],
    ['POST', 'https://evil.test/api/456/envelope/'],
    ['POST', 'https://o123.ingest.sentry.io/api/123/envelope/'],
    ['POST', 'https://o123.ingest.sentry.io/api/456/store/'],
    ['POST', 'https://o123.ingest.sentry.io/api/456/envelope'],
    ['POST', 'https://o123.ingest.sentry.io/api/456/envelope/extra'],
    ['POST', 'https://o123.ingest.sentry.io/'],
  ])('does not broaden egress with telemetry enabled: %s %s', async (method, url) => {
    const response = await outbound(
      { containerId: 'container-1', egressAllowlist: [] },
      sentry
    ).fetch(new Request(url, { method, headers: { Host: 'o123.ingest.sentry.io' } }));

    expect(response.status).toBe(403);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { CLOUD_AGENT_SENTRY_DSN: 'http://key@o123.ingest.sentry.io/456' },
    { CLOUD_AGENT_SENTRY_DSN: 'invalid' },
    { CLOUD_AGENT_SENTRY_DSN: 'https://key@o123.ingest.sentry.io/not-a-project' },
  ])('fails closed without valid trusted telemetry configuration: %j', async configuration => {
    const response = await outbound(
      { containerId: 'container-1', egressAllowlist: [] },
      configuration
    ).fetch(
      new Request('https://o123.ingest.sentry.io/api/456/envelope/', {
        method: 'POST',
        headers: { CLOUD_AGENT_SENTRY_DSN: sentry.CLOUD_AGENT_SENTRY_DSN },
      })
    );

    expect(response.status).toBe(403);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('does not follow a redirect from the trusted telemetry endpoint', async () => {
    vi.mocked(handleManagedScmOutbound).mockImplementationOnce(async request => {
      expect(request.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } });
    });

    const response = await outbound(
      { containerId: 'container-1', egressAllowlist: [] },
      sentry
    ).fetch(new Request('https://o123.ingest.sentry.io/api/456/envelope/', { method: 'POST' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://evil.test/');
    expect(handleManagedScmOutbound).toHaveBeenCalledOnce();

    const redirected = await outbound(
      { containerId: 'container-1', egressAllowlist: [] },
      sentry
    ).fetch(new Request('https://evil.test/', { method: 'POST' }));
    expect(redirected.status).toBe(403);
    expect(handleManagedScmOutbound).toHaveBeenCalledOnce();
  });

  it('does not let telemetry bypass invalid pinned policy props', async () => {
    const response = await outbound(
      { containerId: 'container-1', egressAllowlist: ['*'] },
      sentry
    ).fetch(new Request('https://o123.ingest.sentry.io/api/456/envelope/', { method: 'POST' }));

    expect(response.status).toBe(502);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it.each(
    [null, ['*'], ['127.0.0.1'], 'example.com'].map(egressAllowlist => ({ egressAllowlist }))
  )('fails closed for invalid runtime props: %j', async ({ egressAllowlist }) => {
    const response = await outbound({
      containerId: 'container-1',
      egressAllowlist,
    } as ContainersOutboundProps).fetch(new Request('https://example.com/'));
    expect(response.status).toBe(502);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('forwards HTTPS Session Sync requests only through the service binding', async () => {
    const sessionSync = vi.fn(async (_request: Request) => new Response('synced'));
    const worker = outbound(
      { containerId: 'container-1', egressAllowlist: ['session-sync.kiloapps.io'] },
      { SESSION_SYNC: { fetch: sessionSync } } as unknown as Partial<ContainersOutboundEnv>
    );
    const synced = await worker.fetch(
      new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic', { method: 'PUT' })
    );
    expect(await synced.text()).toBe('synced');
    for (const origin of [
      'http://session-sync.kiloapps.io',
      'https://session-sync.kiloapps.io.',
      'http://session-sync.kiloapps.io.',
    ]) {
      const refused = await worker.fetch(
        new Request(`${origin}/v1/sessions/ses_synthetic`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer synthetic-handle' },
        })
      );
      expect(refused.status, origin).toBe(403);
    }
    expect(sessionSync).toHaveBeenCalledTimes(1);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('fails closed without a runtime-bound container id', async () => {
    const response = await outbound({ containerId: '', egressAllowlist: ['example.com'] }).fetch(
      new Request('https://example.com/')
    );
    expect(response.status).toBe(502);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });
});

describe('ContainersOutbound runtime proxy origin', () => {
  const env = {
    NEXTAUTH_SECRET: 'origin-test-secret',
    WORKER_URL: 'https://control.example.com',
  } as Partial<ContainersOutboundEnv>;

  async function forwardedHeader(url: string): Promise<string | null | undefined> {
    await outbound({ containerId: 'container-1' }, env).fetch(
      new Request(url, { headers: { [RUNTIME_PROXY_ORIGIN_HEADER]: 'forged' } })
    );
    return vi
      .mocked(handleManagedScmOutbound)
      .mock.calls[0]?.[0].headers.get(RUNTIME_PROXY_ORIGIN_HEADER);
  }

  it('replaces a sandbox-supplied proof with this container proof for the facade', async () => {
    const expected = await runtimeProxyOriginProof(env, 'container-1');
    expect(expected).toEqual(expect.any(String));
    expect(await forwardedHeader('https://control.example.com/api/profile')).toBe(expected);
    expect(await runtimeProxyOriginProof(env, 'container-2')).not.toBe(expected);
  });

  it('replaces the proof before sending Session Sync uploads through the binding', async () => {
    const sessionSync = vi.fn(async (_request: Request) => new Response('synced'));
    const worker = outbound({ containerId: 'container-1' }, {
      ...env,
      SESSION_SYNC: { fetch: sessionSync },
    } as unknown as Partial<ContainersOutboundEnv>);
    await worker.fetch(
      new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic/batches', {
        method: 'POST',
        headers: { [RUNTIME_PROXY_ORIGIN_HEADER]: 'forged' },
      })
    );
    expect(sessionSync).toHaveBeenCalledTimes(1);
    expect(sessionSync.mock.calls[0]?.[0].headers.get(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(
      await runtimeProxyOriginProof(env, 'container-1')
    );
  });

  it('strips sandbox client-IP headers before forwarding to Session Sync', async () => {
    const sessionSync = vi.fn(async (_request: Request) => new Response('synced'));
    const worker = outbound({ containerId: 'container-1' }, {
      ...env,
      SESSION_SYNC: { fetch: sessionSync },
    } as unknown as Partial<ContainersOutboundEnv>);
    await worker.fetch(
      new Request('https://session-sync.kiloapps.io/v1/auth/exchange', {
        method: 'POST',
        headers: {
          'CF-Connecting-IP': '192.0.2.10',
          'X-Forwarded-For': '198.51.100.20, 192.0.2.10',
        },
      })
    );
    const forwarded = sessionSync.mock.calls[0]?.[0];
    expect(forwarded?.headers.get(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(
      await runtimeProxyOriginProof(env, 'container-1')
    );
    expect(forwarded?.headers.has('CF-Connecting-IP')).toBe(false);
    expect(forwarded?.headers.has('X-Forwarded-For')).toBe(false);
  });

  it.each(['https://example.com/api/profile', 'https://control.example.com/kilo/session'])(
    'strips the proof header from requests outside the facade: %s',
    async url => {
      expect(await forwardedHeader(url)).toBeNull();
    }
  );

  it('stamps the proof on the personal commit signing route', async () => {
    const expected = await runtimeProxyOriginProof(env, 'container-1');
    expect(await forwardedHeader('https://control.example.com/api/git-sign')).toBe(expected);
  });

  it('stamps the proof on a prefixed deployment facade', async () => {
    const prefixed = {
      ...env,
      WORKER_URL: 'https://control.example.com/preview/kilo',
    } as Partial<ContainersOutboundEnv>;
    await outbound({ containerId: 'container-1' }, prefixed).fetch(
      new Request('https://control.example.com/preview/kilo/api/git-sign', {
        method: 'POST',
        headers: { [RUNTIME_PROXY_ORIGIN_HEADER]: 'forged' },
      })
    );
    const proof = vi
      .mocked(handleManagedScmOutbound)
      .mock.calls[0]?.[0].headers.get(RUNTIME_PROXY_ORIGIN_HEADER);
    expect(proof).toBe(await runtimeProxyOriginProof(prefixed, 'container-1'));
  });
});

describe('ContainersOutbound WebSocket diagnostics', () => {
  function captureDiagnostics() {
    const info = vi.fn();
    const withFields = vi
      .spyOn(logger, 'withFields')
      .mockReturnValue(Object.assign(Object.create(logger), { info }));
    const attempts = () =>
      withFields.mock.calls
        .map(([fields]) => fields as Record<string, unknown>)
        .filter(fields => fields.logTag === CONTAINER_EGRESS_WEBSOCKET_ATTEMPT_LOG_TAG);
    return { info, attempts };
  }

  function upgradeRequest(url: string, headers: Record<string, string> = {}): Request {
    return new Request(url, {
      headers: { Upgrade: 'websocket', Connection: 'Upgrade', ...headers },
    });
  }

  it('logs one attempt for a WebSocket upgrade and no request details', async () => {
    const { info, attempts } = captureDiagnostics();
    const upgrade = { status: 101 } as Response;
    vi.mocked(handleManagedScmOutbound).mockResolvedValueOnce(upgrade);
    const request = upgradeRequest('https://realtime.example.com/runner/websocket?vsn=2.0.0', {
      Authorization: 'Bearer join-secret',
    });

    const response = await outbound({ containerId: 'container-1' }).fetch(request);

    expect(response).toBe(upgrade);
    expect(attempts()).toEqual([
      {
        logTag: CONTAINER_EGRESS_WEBSOCKET_ATTEMPT_LOG_TAG,
        containersOutboundRan: true,
        host: '[redacted]',
        method: 'GET',
        status: 101,
        durationMs: expect.any(Number),
        threw: false,
      },
    ]);
    expect(info).toHaveBeenCalledExactlyOnceWith('Container egress WebSocket attempt');
    expect(JSON.stringify(attempts())).not.toMatch(/runner|vsn|join-secret|Bearer/);
  });

  it.each([
    `kcp1.c2J4.secret.${'a'.repeat(64)}.example.com`,
    `prefix-kcp1.c2J4.kilo.${'b'.repeat(64)}`,
  ])('redacts a hostname that carries a control-plane credential', async hostname => {
    const { attempts } = captureDiagnostics();

    await outbound({ containerId: 'container-1' }).fetch(upgradeRequest(`https://${hostname}/`));

    expect(attempts()).toEqual([expect.objectContaining({ host: '[redacted]' })]);
    expect(JSON.stringify(attempts())).not.toContain('kcp1');
  });

  it('does not log a request without a WebSocket upgrade', async () => {
    const { attempts } = captureDiagnostics();

    await outbound({ containerId: 'container-1' }).fetch(new Request('https://example.com/'));

    expect(attempts()).toEqual([]);
  });

  it('logs a rejected upgrade before the egress core runs', async () => {
    const { attempts } = captureDiagnostics();

    const response = await outbound({
      containerId: 'container-1',
      egressAllowlist: ['*'],
    }).fetch(upgradeRequest('https://example.com/socket'));

    expect(response.status).toBe(502);
    expect(attempts()).toEqual([
      expect.objectContaining({ host: '[redacted]', status: 502, threw: false }),
    ]);
    expect(handleManagedScmOutbound).not.toHaveBeenCalled();
  });

  it('logs a thrown upgrade attempt and rethrows it', async () => {
    const { attempts } = captureDiagnostics();
    vi.mocked(handleManagedScmOutbound).mockRejectedValueOnce(
      new Error('synthetic upstream failure')
    );

    await expect(
      outbound({ containerId: 'container-1' }).fetch(upgradeRequest('https://example.com/socket'))
    ).rejects.toThrow('synthetic upstream failure');

    expect(attempts()).toEqual([
      expect.objectContaining({
        host: '[redacted]',
        method: 'GET',
        status: 0,
        durationMs: expect.any(Number),
        threw: true,
      }),
    ]);
  });

  it('keeps the host label bounded across distinct workload-chosen hostnames', async () => {
    const { attempts } = captureDiagnostics();
    const hostnames = [
      'tenant-one.example.net',
      'tenant-two.example.org',
      'tenant-three.example.com',
      'socket.example.io',
      'another-destination.example.dev',
    ];

    for (const hostname of hostnames) {
      await outbound({ containerId: 'container-1' }).fetch(
        upgradeRequest(`https://${hostname}/socket?id=1`)
      );
    }

    const records = attempts();
    expect(records).toHaveLength(hostnames.length);
    expect(new Set(records.map(record => record.host))).toEqual(new Set(['[redacted]']));
    for (const hostname of hostnames) {
      expect(JSON.stringify(records)).not.toContain(hostname);
    }
  });
});
