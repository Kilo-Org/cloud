import { afterEach, describe, expect, it, vi } from 'vitest';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import type { ResolvedScmCapability } from './authorization.js';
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
    capability: 'kgh2.resolved',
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
      });
      expect(forward).toHaveBeenCalledOnce();
      const forwarded = forward.mock.calls[0]?.[0];
      expect(forwarded?.url).toBe(url);
      expect(forwarded?.method).toBe('POST');
      expect(forwarded?.headers.get('Host')).toBe(new URL(url).host);
      expect(forwarded?.redirect).toBe('manual');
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
    expect(logging.withFields).toHaveBeenCalledOnce();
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

  it.each(providers)('does not forward rejected $provider authority', async fixture => {
    const redeem = vi.fn().mockResolvedValue({ success: false, reason: 'container_mismatch' });
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const capability: ResolvedScmCapability = fixture;
    const response = await forwardResolvedScmCapability(
      new Request(fixture.url),
      { [fixture.method]: redeem },
      capability,
      'wrong-container'
    );
    expect(response.status).toBe(502);
    expect(redeem).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('GitHub egress route', () => {
  const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
  const capability: ResolvedScmCapability = { provider: 'github', capability: 'kgh2.resolved' };
  const sharedRedemption = {
    success: true as const,
    authorization: 'Bearer synthetic-upstream-secret',
    installationId: '123',
    source: 'installation' as const,
    appType: 'standard' as const,
    egress: { route: 'shared' as const, organizationId: ORGANIZATION },
  };
  const directRedemption = {
    ...sharedRedemption,
    egress: { route: 'direct' as const, organizationId: null },
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function githubRequest(url: string, method = 'GET'): Request {
    return new Request(url, {
      method,
      headers: maybeBody(method, url),
    });
  }

  function maybeBody(method: string, url: string): Record<string, string> {
    const headers: Record<string, string> = { Authorization: 'Bearer capability' };
    if (method === 'POST' && url.endsWith('/git-receive-pack')) {
      headers['Content-Type'] = 'application/x-git-receive-pack-request';
    }
    return headers;
  }

  it('sends a shared-route API request through the egress with the enrolled organization', async () => {
    const egressFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('egress')
    );
    const directFetch = vi.fn();
    vi.stubGlobal('fetch', directFetch);
    const githubEgress = vi.fn(() => egressFetch);
    const redeem = vi.fn().mockResolvedValue(sharedRedemption);

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/pulls/42'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(await response.text()).toBe('egress');
    expect(githubEgress).toHaveBeenCalledExactlyOnceWith(ORGANIZATION);
    expect(egressFetch).toHaveBeenCalledOnce();
    expect(directFetch).not.toHaveBeenCalled();
    const forwarded = egressFetch.mock.calls[0]?.[0] as Request;
    expect(forwarded.url).toBe('https://api.github.com/repos/acme/repo/pulls/42');
    expect(forwarded.headers.get('Authorization')).toBe('Bearer synthetic-upstream-secret');
    expect(forwarded.headers.get('Host')).toBeNull();
  });

  it('keeps a direct-route API request on the direct transport', async () => {
    const egressFetch = vi.fn();
    const directFetch = vi.fn(async () => new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const githubEgress = vi.fn(() => egressFetch);
    const redeem = vi.fn().mockResolvedValue(directRedemption);

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/pulls/42'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(await response.text()).toBe('direct');
    expect(githubEgress).not.toHaveBeenCalled();
    expect(egressFetch).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it('treats a redemption without an egress route as direct', async () => {
    const directFetch = vi.fn(async () => new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const githubEgress = vi.fn(() => {
      throw new Error('unexpected egress route');
    });
    const redeem = vi.fn().mockResolvedValue({
      success: true,
      authorization: 'Bearer synthetic-upstream-secret',
      installationId: '123',
      source: 'installation',
      appType: 'standard',
    });

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/pulls/42'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(await response.text()).toBe('direct');
    expect(githubEgress).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it.each([
    'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
    'https://github.com/acme/repo.git/info/refs?service=git-receive-pack',
    'https://github.com/acme/repo.git/git-upload-pack',
    'https://github.com/acme/repo.git/git-receive-pack',
    'https://github.com/acme/repo.git/info/lfs/objects/batch',
  ])('keeps container Git on its existing direct path: %s', async url => {
    const egressFetch = vi.fn();
    const directFetch = vi.fn(async () => new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const githubEgress = vi.fn(() => egressFetch);
    const redeem = vi.fn().mockResolvedValue(sharedRedemption);

    const response = await forwardResolvedScmCapability(
      githubRequest(url, url.endsWith('/git-receive-pack') ? 'POST' : 'GET'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(await response.text()).toBe('direct');
    expect(githubEgress).not.toHaveBeenCalled();
    expect(egressFetch).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it('fails closed for a shared route without an egress builder', async () => {
    const directFetch = vi.fn();
    vi.stubGlobal('fetch', directFetch);
    const redeem = vi.fn().mockResolvedValue(sharedRedemption);

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/pulls/42'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container'
    );

    expect(response.status).toBe(502);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it('fails closed when the egress builder cannot start', async () => {
    const directFetch = vi.fn();
    vi.stubGlobal('fetch', directFetch);
    const redeem = vi.fn().mockResolvedValue(sharedRedemption);
    const githubEgress = vi.fn(() => {
      throw new TypeError('egress configuration unavailable');
    });

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/pulls/42'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(response.status).toBe(502);
    expect(githubEgress).toHaveBeenCalledExactlyOnceWith(ORGANIZATION);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it('refuses a shared-route GitHub archive read without following the redirect or going direct', async () => {
    const directFetch = vi.fn();
    vi.stubGlobal('fetch', directFetch);
    const egressFetch = vi.fn();
    const githubEgress = vi.fn(() => egressFetch);
    const redeem = vi.fn().mockResolvedValue(sharedRedemption);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const response = await forwardResolvedScmCapability(
        githubRequest('https://api.github.com/repos/acme/repo/tarball/main'),
        { redeemGitHubSessionCapability: redeem },
        capability,
        'trusted-container',
        githubEgress
      );

      expect(response.status).toBe(502);
      await expect(response.text()).resolves.toBe(
        'GitHub archive downloads are unavailable for this organization'
      );
      expect(githubEgress).not.toHaveBeenCalled();
      expect(egressFetch).not.toHaveBeenCalled();
      expect(directFetch).not.toHaveBeenCalled();
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        event: 'github_egress_denied',
        code: 'egress_archive_redirect_unsupported',
        caller: 'cloud-agent-next',
        host: 'api.github.com',
        method: 'GET',
      });
    } finally {
      log.mockRestore();
    }
  });

  it('passes a direct-route GitHub archive redirect through unchanged', async () => {
    const directFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://codeload.github.com/acme/repo/tar.gz/main' },
        })
    );
    vi.stubGlobal('fetch', directFetch);
    const githubEgress = vi.fn(() => {
      throw new Error('unexpected egress route');
    });
    const redeem = vi.fn().mockResolvedValue(directRedemption);

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/tarball/main'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(
      'https://codeload.github.com/acme/repo/tar.gz/main'
    );
    expect(githubEgress).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it('refuses a redemption without installation proof and sends no direct request', async () => {
    const directFetch = vi.fn();
    vi.stubGlobal('fetch', directFetch);
    const egressFetch = vi.fn();
    const githubEgress = vi.fn(() => egressFetch);
    const redeem = vi.fn().mockResolvedValue({
      success: false,
      reason: 'installation_unavailable',
    });

    const response = await forwardResolvedScmCapability(
      githubRequest('https://api.github.com/repos/acme/repo/pulls/42'),
      { redeemGitHubSessionCapability: redeem },
      capability,
      'trusted-container',
      githubEgress
    );

    expect(response.status).toBe(502);
    expect(githubEgress).not.toHaveBeenCalled();
    expect(egressFetch).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
  });
});
