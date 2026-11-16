import { afterEach, describe, expect, it, vi } from 'vitest';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import { forwardResolvedScmCapability } from './managed-forwarding.js';

const logging = vi.hoisted(() => {
  const logger = { withFields: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  logger.withFields.mockReturnValue(logger);
  return logger;
});
vi.mock('../logger.js', () => ({ logger: logging }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const providers = [
  {
    provider: 'github',
    capability: 'kgh3.resolved',
    method: 'redeemGitHubSessionCapability',
    url: 'https://api.github.com/graphql?synthetic=query-secret',
    result: { success: true, authorization: 'Bearer synthetic-upstream-secret' },
  },
  {
    provider: 'gitlab',
    capability: 'kgl2.resolved',
    method: 'redeemGitLabSessionCapability',
    url: 'https://gitlab.com:8443/api/v4/projects/acme%2Frepo/issues?synthetic=query-secret',
    result: { success: true, headers: { 'PRIVATE-TOKEN': 'synthetic-upstream-secret' } },
  },
  {
    provider: 'bitbucket',
    capability: 'kbb1.resolved',
    method: 'redeemBitbucketSessionCapability',
    url: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests?synthetic=query-secret',
    result: { success: true, headers: { authorization: 'Bearer synthetic-upstream-secret' } },
  },
] as const;

describe('forwardResolvedScmCapability', () => {
  it.each(providers)(
    'forwards $provider with resolved authority, without following the request alias',
    async ({ provider, capability, method, url, result }) => {
      const alias = createControlPlaneCredential('sbx_other_authority', provider);
      const redeem = vi.fn().mockResolvedValue(result);
      const getByName = vi.fn(() => {
        throw new Error('Must not route using the request alias');
      });
      const tokenService = { [method]: redeem, SANDBOX_CONTROL: { getByName } };
      const redirect = new Response(null, {
        status: 302,
        headers: { Location: 'https://unapproved.example/redirect' },
      });
      const forward = vi.fn(async (_request: Request) => redirect);
      vi.stubGlobal('fetch', forward);
      const request = new Request(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alias}`,
          ...(provider === 'gitlab' ? { 'PRIVATE-TOKEN': alias } : {}),
          'Content-Type': 'application/json',
          Host: 'guest-supplied.invalid',
        },
        body: '{"synthetic":"body"}',
      });

      const response = await forwardResolvedScmCapability(
        request,
        tokenService,
        { provider, capability },
        'trusted-admitted-container'
      );

      expect(response).toBe(redirect);
      expect(getByName).not.toHaveBeenCalled();
      expect(redeem).toHaveBeenCalledExactlyOnceWith({
        capability,
        outboundContainerId: 'trusted-admitted-container',
        requestMethod: 'POST',
        requestUrl: url,
        // The task policy inspects the canonical JSON body of a GitHub API request.
        ...(provider === 'github'
          ? {
              requestContentType: 'application/json',
              requestBody: new TextEncoder().encode('{"synthetic":"body"}'),
            }
          : {}),
      });
      expect(forward).toHaveBeenCalledOnce();
      const forwarded = forward.mock.calls[0]?.[0];
      expect(forwarded?.url).toBe(url);
      expect(forwarded?.method).toBe('POST');
      // A GitHub task request is rebuilt without guest headers, so fetch derives the host.
      expect(forwarded?.headers.get('Host')).toBe(provider === 'github' ? null : new URL(url).host);
      expect(forwarded?.redirect).toBe('manual');
      expect(forwarded?.headers.get('Content-Length')).toBeNull();
      expect(await forwarded?.text()).toBe('{"synthetic":"body"}');
      expect(forwarded?.headers.get('Authorization')).toBe(
        provider === 'gitlab' ? null : 'Bearer synthetic-upstream-secret'
      );
      expect(forwarded?.headers.get('PRIVATE-TOKEN')).toBe(
        provider === 'gitlab' ? 'synthetic-upstream-secret' : null
      );
      expect(request.headers.get('Authorization')).toBe(`Bearer ${alias}`);
      expect(logging.withFields).not.toHaveBeenCalled();
    }
  );

  it.each(providers)('logs one bounded upstream failure for $provider', async fixture => {
    const upstream = new Response('synthetic-body-secret', { status: 503 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
    const response = await forwardResolvedScmCapability(
      new Request(fixture.url),
      { [fixture.method]: vi.fn().mockResolvedValue(fixture.result) },
      fixture,
      'trusted-container'
    );
    expect(response).toBe(upstream);
    expect(logging.warn).toHaveBeenCalledExactlyOnceWith('Managed SCM upstream error response');
    expect(logging.withFields).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: fixture.provider, upstreamStatus: 503 })
    );
    const fields = JSON.stringify(logging.withFields.mock.calls);
    for (const secret of [
      fixture.capability,
      'query-secret',
      'synthetic-upstream-secret',
      'synthetic-body-secret',
    ]) {
      expect(fields).not.toContain(secret);
    }
  });

  it('keeps the GitHub quota diagnostic without logging the same response twice', async () => {
    const fixture = providers[0];
    const upstream = new Response(null, { status: 429 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
    const response = await forwardResolvedScmCapability(
      new Request(fixture.url),
      { [fixture.method]: vi.fn().mockResolvedValue(fixture.result) },
      fixture,
      'trusted-container'
    );
    expect(response).toBe(upstream);
    expect(logging.warn).toHaveBeenCalledExactlyOnceWith(
      'Managed GitHub upstream rate-limit response'
    );
    expect(logging.info).not.toHaveBeenCalled();
    expect(logging.withFields).toHaveBeenCalledOnce();
  });

  const rateLimitEvidence: Array<{
    label: string;
    evidenceHeaders: Record<string, string>;
    evidenceBody?: string;
    quotaClass: string;
    bodySignal: string;
  }> = [
    {
      label: 'an exhausted quota',
      evidenceHeaders: { 'x-ratelimit-remaining': '0' },
      quotaClass: 'primary_exhausted',
      bodySignal: 'none',
    },
    {
      label: 'retry-after',
      evidenceHeaders: { 'retry-after': '30' },
      quotaClass: 'unknown',
      bodySignal: 'none',
    },
    {
      label: 'a secondary rate-limit body',
      evidenceHeaders: {},
      evidenceBody: 'You have exceeded a secondary rate limit.',
      quotaClass: 'secondary_or_abuse_signal',
      bodySignal: 'secondary_limit',
    },
    {
      label: 'a Too Many Requests body',
      evidenceHeaders: {},
      evidenceBody: 'Too Many Requests',
      quotaClass: 'unknown',
      bodySignal: 'too_many_requests',
    },
  ];
  it.each(rateLimitEvidence)(
    'logs a GitHub 403 with $label as a rate limit',
    async ({ evidenceHeaders, evidenceBody, quotaClass, bodySignal }) => {
      const fixture = providers[0];
      const upstream = new Response(evidenceBody ?? null, {
        status: 403,
        headers: {
          'x-ratelimit-limit': '5000',
          'x-ratelimit-resource': 'core',
          ...evidenceHeaders,
        },
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
      const response = await forwardResolvedScmCapability(
        new Request('https://api.github.com/user'),
        { [fixture.method]: vi.fn().mockResolvedValue(fixture.result) },
        { provider: 'github', capability: 'kgh2.resolved' },
        'trusted-container'
      );
      expect(response).toBe(upstream);
      expect(logging.warn).toHaveBeenCalledExactlyOnceWith(
        'Managed GitHub upstream rate-limit response'
      );
      expect(logging.info).not.toHaveBeenCalled();
      expect(logging.withFields).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          upstreamStatus: 403,
          quotaClass,
          bodySignal,
        })
      );
    }
  );

  it('logs a GitHub 403 without rate-limit evidence as one bounded access denial', async () => {
    const body = JSON.stringify({ message: 'Resource not accessible by integration' });
    const upstream = new Response(body, {
      status: 403,
      headers: {
        'x-ratelimit-limit': '4321',
        'x-ratelimit-remaining': '4302',
        'x-ratelimit-resource': 'core',
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
    const response = await forwardResolvedScmCapability(
      new Request('https://api.github.com/user', {
        headers: { 'User-Agent': 'GitHub CLI 2.82.1' },
      }),
      {
        redeemGitHubSessionCapability: vi.fn().mockResolvedValue({
          success: true,
          authorization: 'Bearer synthetic-upstream-secret',
          installationId: 'installation-1',
          source: 'installation',
          appType: 'standard',
        }),
      },
      { provider: 'github', capability: 'kgh2.resolved' },
      'trusted-container'
    );
    expect(response).toBe(upstream);
    expect(logging.warn).not.toHaveBeenCalled();
    expect(logging.info).toHaveBeenCalledExactlyOnceWith('Managed GitHub upstream access denied');
    expect(logging.withFields).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        client: 'github-cli',
        method: 'GET',
        route: 'user',
        upstreamStatus: 403,
        quotaClass: 'unknown',
        bodySignal: 'none',
        accessSignal: 'installation_token_denied',
        githubInstallationId: 'installation-1',
        githubAuthSource: 'installation',
        githubAppType: 'standard',
      })
    );
    await expect(response.text()).resolves.toBe(body);
    const logs = JSON.stringify(logging.withFields.mock.calls);
    expect(logs).not.toContain('Resource not accessible');
    expect(logs).not.toContain('synthetic-upstream-secret');
  });

  it.each(providers)('fails closed for $provider without a redemption binding', async fixture => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const response = await forwardResolvedScmCapability(
      new Request(fixture.url),
      {},
      fixture,
      'trusted-container'
    );
    expect(response.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    { ...providers[0], status: 403, message: 'GitHub authorization denied' },
    { ...providers[1], status: 502, message: 'GitLab authorization unavailable' },
    { ...providers[2], status: 502, message: 'Bitbucket authorization unavailable' },
  ])('does not forward $provider authority for a different container', async fixture => {
    const redeem = vi.fn().mockResolvedValue({ success: false, reason: 'container_mismatch' });
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const response = await forwardResolvedScmCapability(
      new Request(fixture.url),
      { [fixture.method]: redeem },
      fixture,
      'wrong-container'
    );
    expect(response.status).toBe(fixture.status);
    expect(await response.text()).toBe(fixture.message);
    expect(redeem).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();
    expect(logging.withFields).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ failureStage: 'redemption-policy', reason: 'container_mismatch' })
    );
  });

  it.each(['repository_mismatch', 'operation_not_allowed', 'invalid_capability'])(
    'preserves the GitHub task policy rejection for %s',
    async reason => {
      const fixture = providers[0];
      const redeem = vi.fn().mockResolvedValue({ success: false, reason });
      const forward = vi.fn();
      vi.stubGlobal('fetch', forward);

      const response = await forwardResolvedScmCapability(
        new Request(fixture.url),
        { [fixture.method]: redeem },
        fixture,
        'trusted-container'
      );

      expect(response.status).toBe(403);
      expect(await response.text()).toBe(
        `${reason}: Open Repository access, then retry the operation in this workspace.`
      );
      expect(redeem).toHaveBeenCalledOnce();
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'source_unavailable',
      503,
      'source_unavailable: Open Repository access, then retry the operation in this workspace.',
    ],
    ['capability_configuration_error', 502, 'GitHub authorization unavailable'],
    ['repository_permissions_unavailable', 502, 'GitHub authorization unavailable'],
  ] as const)(
    'returns %s recovery status and forwards once redemption recovers',
    async (reason, expectedStatus, expectedBody) => {
      const fixture = providers[0];
      const redeem = vi
        .fn()
        .mockResolvedValueOnce({ success: false, reason })
        .mockResolvedValueOnce(fixture.result);
      const tokenService = { [fixture.method]: redeem };
      const upstream = new Response('forwarded');
      const forward = vi.fn().mockResolvedValue(upstream);
      vi.stubGlobal('fetch', forward);

      const failure = await forwardResolvedScmCapability(
        new Request(fixture.url),
        tokenService,
        fixture,
        'trusted-container'
      );
      expect(failure.status).toBe(expectedStatus);
      expect(await failure.text()).toBe(expectedBody);
      expect(forward).not.toHaveBeenCalled();
      expect(logging.withFields).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ failureStage: 'redemption-policy', reason })
      );

      const recovered = await forwardResolvedScmCapability(
        new Request(fixture.url),
        tokenService,
        fixture,
        'trusted-container'
      );
      expect(recovered).toBe(upstream);
      expect(redeem).toHaveBeenCalledTimes(2);
      expect(forward).toHaveBeenCalledOnce();
    }
  );

  it('forwards kgh2 GraphQL createCommitOnBranch bodies up to 6 MiB and rejects bodies above 6 MiB', async () => {
    const largePayload = JSON.stringify({
      query: 'mutation { createCommitOnBranch(input: $input) { commit { oid } } }',
      variables: {
        input: {
          branch: { repositoryNameWithOwner: 'acme/repo', branchName: 'main' },
          fileChanges: { additions: [{ path: 'big.txt', contents: 'A'.repeat(4 * 1024 * 1024) }] },
        },
      },
    });
    const redeem = vi.fn().mockResolvedValue({
      success: true,
      authorization: 'Bearer synthetic-scoped-token',
    });
    const forward = vi.fn(async (request: Request) =>
      Response.json({
        size: (await request.text()).length,
        contentLength: request.headers.get('Content-Length'),
      })
    );
    vi.stubGlobal('fetch', forward);

    const response = await forwardResolvedScmCapability(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer kgh2.resolved',
          'Content-Type': 'application/json',
          'Content-Length': String(largePayload.length),
        },
        body: largePayload,
      }),
      { redeemGitHubSessionCapability: redeem },
      { provider: 'github', capability: 'kgh2.resolved' },
      'trusted-container'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      size: largePayload.length,
      contentLength: String(new TextEncoder().encode(largePayload).byteLength),
    });
    expect(redeem).toHaveBeenCalledOnce();
    const call = redeem.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      capability: 'kgh2.resolved',
      outboundContainerId: 'trusted-container',
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      requestContentType: 'application/json',
    });
    expect(call?.requestBody).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(call?.requestBody)).toBe(largePayload);

    redeem.mockClear();
    forward.mockClear();
    const oversized = await forwardResolvedScmCapability(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer kgh2.resolved',
          'Content-Type': 'application/json',
          'Content-Length': String(6 * 1024 * 1024 + 1),
        },
        body: 'x',
      }),
      { redeemGitHubSessionCapability: redeem },
      { provider: 'github', capability: 'kgh2.resolved' },
      'trusted-container'
    );
    expect(oversized.status).toBe(502);
    expect(redeem).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('remains compatible with an old git-token-service that ignores kgh2 requestContentType and requestBody', async () => {
    const oldRedeem = vi.fn(
      async (params: {
        capability: string;
        outboundContainerId: string;
        requestMethod: string;
        requestUrl: string;
      }) => {
        // Old git-token-service reads only the four legacy fields and ignores extra fields.
        const { capability, outboundContainerId, requestMethod, requestUrl } = params;
        if (capability !== 'kgh2.resolved' || outboundContainerId !== 'trusted-container') {
          return { success: false, reason: 'invalid_capability' };
        }
        if (requestMethod !== 'POST' || requestUrl !== 'https://api.github.com/graphql') {
          return { success: false, reason: 'invalid_upstream_request' };
        }
        return { success: true, authorization: 'Bearer synthetic-legacy-upstream-token' };
      }
    );
    const forward = vi.fn(async (request: Request) =>
      Response.json({
        authorization: request.headers.get('Authorization'),
        body: await request.text(),
      })
    );
    vi.stubGlobal('fetch', forward);
    const graphql = '{"query":"query { repository(owner: \\"acme\\", name: \\"repo\\") { id } }"}';
    const response = await forwardResolvedScmCapability(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer kgh2.resolved',
          'Content-Type': 'application/json',
        },
        body: graphql,
      }),
      { redeemGitHubSessionCapability: oldRedeem },
      { provider: 'github', capability: 'kgh2.resolved' },
      'trusted-container'
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      authorization: 'Bearer synthetic-legacy-upstream-token',
      body: graphql,
    });
    expect(oldRedeem).toHaveBeenCalledOnce();
  });
});
