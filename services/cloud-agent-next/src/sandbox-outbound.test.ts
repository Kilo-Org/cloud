import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS,
  GITHUB_RATE_LIMIT_MAX_RETRY_DELAY_MS,
} from './github-rate-limit-diagnostics.js';

const logging = vi.hoisted(() => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  return { logger };
});

vi.mock('./logger.js', () => ({ logger: logging.logger }));

import { handleManagedScmOutbound } from './sandbox-outbound.js';
import {
  ISOLATED_OUTBOUND_TIMEOUT_MS,
  isolatedRepositoryOutbound,
} from './sandbox-containers/isolated-repository-outbound.js';
import { SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS } from './bounded-request-body.js';
import { builderCredentialScope } from './network-secrets/builder-scope.js';
import { builderSandboxId } from './environment-build/builder-identity.js';
import {
  createControlPlaneCredential,
  type ControlCredentialPurpose,
} from './sandbox-control/managed-credential.js';

const CAPABILITY = 'kgh2.opaque';
const LEGACY_CAPABILITY = 'kgh1.opaque';
const GITLAB_CAPABILITY = 'kgl2.opaque';
const LEGACY_GITLAB_CAPABILITY = 'kgl1.opaque';
const OUTBOUND_CONTEXT = { containerId: 'container-test', className: 'SandboxContainment' };
const REDEEMED_GIT_AUTHORIZATION = `Basic ${Buffer.from('x-access-token:upstream-token').toString('base64')}`;
const REDEEMED_GITLAB_AUTHORIZATION = `Basic ${Buffer.from('oauth2:upstream-token').toString('base64')}`;

function basicCredential(password: string, scheme = 'Basic', username = 'x-access-token'): string {
  return `${scheme} ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function createEnv(
  redeemGitHubSessionCapability: ReturnType<typeof vi.fn> = vi.fn(),
  redeemGitLabSessionCapability: ReturnType<typeof vi.fn> = vi.fn()
) {
  return {
    GIT_TOKEN_SERVICE: { redeemGitHubSessionCapability, redeemGitLabSessionCapability },
  } as unknown as Cloudflare.Env;
}

function handleOutbound(request: Request, env: Cloudflare.Env): Promise<Response> {
  return handleManagedScmOutbound(request, env, OUTBOUND_CONTEXT);
}

function serializedLogCalls(): string {
  return JSON.stringify({
    fields: logging.logger.withFields.mock.calls,
    debug: logging.logger.debug.mock.calls,
    info: logging.logger.info.mock.calls,
    warn: logging.logger.warn.mock.calls,
    error: logging.logger.error.mock.calls,
  });
}

describe('handleManagedScmOutbound', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('logs safe GitHub CLI request and redemption failure diagnostics', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'invalid_upstream_request',
    });

    const response = await handleOutbound(
      new Request('https://api.github.com/graphql?secret=query-secret', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
        body: '{}',
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(502);
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        authorizationClass: 'github-managed',
        client: 'github-cli',
        method: 'POST',
        route: 'graphql',
        target: 'github-api',
      })
    );
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityVersion: 'kgh2',
        outboundContainerId: OUTBOUND_CONTEXT.containerId,
        reason: 'invalid_upstream_request',
      })
    );
    const logs = serializedLogCalls();
    expect(logs).not.toContain(CAPABILITY);
    expect(logs).not.toContain('query-secret');
  });

  it('logs when GitHub CLI does not send a managed capability', async () => {
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);

    await handleOutbound(
      new Request('https://api.github.com/user?secret=query-secret', {
        headers: {
          Authorization: 'Bearer explicit-profile-token',
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv()
    );

    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        authorizationClass: 'unmanaged',
        client: 'github-cli',
        method: 'GET',
        route: 'user',
        target: 'github-api',
      })
    );
    const logs = serializedLogCalls();
    expect(logs).not.toContain('explicit-profile-token');
    expect(logs).not.toContain('query-secret');
  });

  it('logs mixed managed and unmanaged GitHub CLI authorization without credential values', async () => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'invalid_upstream_request',
    });

    await handleOutbound(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'PRIVATE-TOKEN': 'explicit-private-secret',
          'User-Agent': 'GitHub CLI 2.82.1',
        },
        body: '{}',
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ authorizationClass: 'mixed' })
    );
    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(serializedLogCalls()).not.toContain('explicit-private-secret');
    expect(serializedLogCalls()).not.toContain(CAPABILITY);
  });

  it('logs conflicting managed GitHub CLI capabilities as mixed', async () => {
    const redeemGitHubSessionCapability = vi.fn();
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const response = await handleOutbound(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'PRIVATE-TOKEN': GITLAB_CAPABILITY,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
        body: '{}',
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(502);
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ authorizationClass: 'mixed' })
    );
    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(serializedLogCalls()).not.toContain(CAPABILITY);
    expect(serializedLogCalls()).not.toContain(GITLAB_CAPABILITY);
  });

  it('redacts untrusted GitHub CLI request paths from diagnostics', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('forwarded')));

    await handleOutbound(
      new Request('https://example.com/private-secret?secret=query-secret', {
        method: 'METHODSECRET',
        headers: {
          Authorization: 'Bearer explicit-profile-token',
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv()
    );

    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'other', route: 'other', target: 'other' })
    );
    const logs = serializedLogCalls();
    expect(logs).not.toContain('private-secret');
    expect(logs).not.toContain('query-secret');
    expect(logs).not.toContain('METHODSECRET');
    expect(logs).not.toContain('explicit-profile-token');
  });

  it('logs the upstream status for redeemed GitHub CLI requests', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
      installationId: 'installation-123',
      source: 'installation',
      appType: 'standard',
    });
    const body = 'upstream-body-secret: permission denied';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 403,
          headers: {
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-used': '5000',
            'x-ratelimit-reset': '1700000000',
            'x-ratelimit-resource': 'core',
            'retry-after': '60',
          },
        })
      )
    );

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/1', {
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(403);
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ upstreamStatus: 403 })
    );
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        githubInstallationId: 'installation-123',
        githubAuthSource: 'installation',
        githubAppType: 'standard',
        upstreamStatus: 403,
        githubRateLimitLimit: '5000',
        githubRateLimitRemaining: '0',
        githubRateLimitUsed: '5000',
        githubRateLimitReset: '1700000000',
        githubRateLimitResource: 'core',
        githubRetryAfter: '60',
        quotaClass: 'primary_exhausted',
        bodySignal: 'none',
      })
    );
    expect(logging.logger.warn).toHaveBeenCalledWith('Managed GitHub upstream rate-limit response');
    await expect(response.text()).resolves.toBe(body);
    const logs = serializedLogCalls();
    expect(logs).not.toContain('upstream-body-secret');
    expect(logs).not.toContain('upstream-token');
  });

  it('forwards a request that needs no credential', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: null,
      installationId: 'installation-123',
      source: 'user',
      appType: 'standard',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response('Not Found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await handleOutbound(
      new Request('https://github.com/other/project.git/info/refs?service=git-upload-pack', {
        headers: {
          Authorization: basicCredential(CAPABILITY),
          'User-Agent': 'git/2.43.0',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(404);
    expect(redeemGitHubSessionCapability).toHaveBeenCalledOnce();
    const forwarded = fetchMock.mock.calls[0]?.[0];
    if (!(forwarded instanceof Request)) throw new Error('Expected a forwarded request');
    expect(forwarded.headers.get('Authorization')).toBeNull();
    expect(forwarded.headers.get('User-Agent')).toBe('git/2.43.0');
  });

  it('keeps forwarding and logs null correlation fields for an older redemption response', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    const body = 'Too Many Requests';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 429 })));

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/1', {
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(429);
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        githubInstallationId: null,
        githubAuthSource: null,
        githubAppType: null,
        quotaClass: 'unknown',
        bodySignal: 'too_many_requests',
      })
    );
    await expect(response.text()).resolves.toBe(body);
  });

  it('keeps diagnostics failures from changing a successful forwarded response', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    logging.logger.withFields.mockImplementationOnce(() => {
      throw new Error('diagnostics unavailable');
    });

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/1', {
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(204);
    expect(logging.logger.warn).not.toHaveBeenCalledWith(
      'Managed GitHub upstream rate-limit response'
    );
  });

  it('keeps a 429 response when rate-limit diagnostics fail', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    const upstreamResponse = new Response('Too Many Requests', { status: 429 });
    vi.spyOn(upstreamResponse, 'clone').mockImplementation(() => {
      throw new Error('clone unavailable');
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstreamResponse));

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/1', {
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(429);
    await expect(response.text()).resolves.toBe('Too Many Requests');
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ quotaClass: 'unknown', bodySignal: 'none' })
    );
  });

  it('keeps a 429 response when the rate-limit warning logger fails', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    const body = 'Too Many Requests';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 429 })));
    logging.logger.warn.mockImplementationOnce(() => {
      throw new Error('warning logger unavailable');
    });

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/1', {
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(429);
    await expect(response.text()).resolves.toBe(body);
  });

  it.each([CAPABILITY, 'kgh3.opaque'])(
    'does not inspect or warn for a successful redeemed GitHub response (%s)',
    async capability => {
      const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
        success: true,
        authorization: REDEEMED_GIT_AUTHORIZATION,
      });
      const clone = vi.spyOn(Response.prototype, 'clone');
      const forward = vi.fn().mockResolvedValue(new Response('forwarded', { status: 200 }));
      vi.stubGlobal('fetch', forward);

      const response = await handleOutbound(
        new Request('https://api.github.com/repos/acme/repo/pulls/1', {
          headers: {
            Authorization: `Bearer ${capability}`,
            'User-Agent': 'GitHub CLI 2.82.1',
          },
        }),
        createEnv(redeemGitHubSessionCapability)
      );

      expect(response.status).toBe(200);
      const forwarded = forward.mock.calls[0]?.[0] as Request;
      expect(forwarded.headers.get('Authorization')).toBe(REDEEMED_GIT_AUTHORIZATION);
      expect(clone).not.toHaveBeenCalled();
      expect(logging.logger.warn).not.toHaveBeenCalledWith(
        'Managed GitHub upstream rate-limit response'
      );
      clone.mockRestore();
    }
  );

  it('distinguishes upstream forwarding failures without logging their messages', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('upstream-secret-message')));

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/1', {
        headers: {
          Authorization: `Bearer ${CAPABILITY}`,
          'User-Agent': 'GitHub CLI 2.82.1',
        },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(response.status).toBe(502);
    expect(logging.logger.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ errorClass: 'error', failureStage: 'upstream-forward' })
    );
    expect(serializedLogCalls()).not.toContain('upstream-secret-message');
    expect(serializedLogCalls()).not.toContain('upstream-token');
  });

  it('redeems a managed Git credential, rewrites authorization and uses manual redirects', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const request = new Request('https://github.com/acme/repo.git/git-receive-pack', {
      method: 'POST',
      headers: {
        Authorization: basicCredential(CAPABILITY),
      },
      body: 'git-body',
    });

    await handleOutbound(request, createEnv(redeemGitHubSessionCapability));

    expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
      capability: CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'POST',
      requestUrl: 'https://github.com/acme/repo.git/git-receive-pack',
    });
    const forwarded = forward.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBe(REDEEMED_GIT_AUTHORIZATION);
    expect(forwarded.headers.get('PRIVATE-TOKEN')).toBeNull();
    expect(forwarded.redirect).toBe('manual');
    expect(await forwarded.text()).toBe('git-body');
  });

  it('fails closed for a managed capability using alternate Basic scheme casing', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'expired_capability',
    });
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      new Request('https://github.com/acme/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: basicCredential(CAPABILITY, 'bAsIc') },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
      capability: CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'GET',
      requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
    });
    expect(response.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });

  it('passes non-capability or malformed Basic credentials through unchanged', async () => {
    const redeemGitHubSessionCapability = vi.fn();
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const authorization = basicCredential('explicit-profile-token');

    await handleOutbound(
      new Request('https://github.com/acme/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: authorization },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    const forwarded = forward.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBe(authorization);
    expect(forwarded.redirect).toBe('follow');

    await handleOutbound(
      new Request('https://github.com/acme/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: 'Basic %not-base64%' },
      }),
      createEnv(redeemGitHubSessionCapability)
    );
    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
  });

  it('redeems a GitHub LFS Basic capability request', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);

    await handleOutbound(
      new Request('https://github.com/acme/repo.git/info/lfs/objects/batch', {
        method: 'POST',
        headers: { Authorization: basicCredential(CAPABILITY) },
        body: '{}',
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
      capability: CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'POST',
      requestUrl: 'https://github.com/acme/repo.git/info/lfs/objects/batch',
    });
    const forwarded = forward.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBe(REDEEMED_GIT_AUTHORIZATION);
    expect(forwarded.redirect).toBe('manual');
    expect(await forwarded.text()).toBe('{}');
  });

  it('passes an ordinary unrelated outbound request through unchanged', async () => {
    const redeemGitHubSessionCapability = vi.fn();
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const request = new Request('https://example.com/resource', {
      headers: { Authorization: 'Bearer explicit-profile-token' },
    });

    await handleOutbound(request, createEnv(redeemGitHubSessionCapability));

    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledWith(request);
  });

  it('preserves native interceptor manual redirects through generic credential-free forwarding', async () => {
    const forward = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://disallowed.test/' },
      })
    );
    vi.stubGlobal('fetch', forward);
    const request = new Request('https://example.com/resource', { redirect: 'manual' });

    const response = await handleOutbound(request, createEnv());

    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(request);
    const forwarded = forward.mock.calls[0]?.[0] as Request | undefined;
    expect(forwarded?.redirect).toBe('manual');
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://disallowed.test/');
  });

  it.each([
    ['GitHub API bearer', { Authorization: 'Bearer kgh3opaque' }],
    ['GitLab Git Basic', { Authorization: basicCredential('kgl42opaque', 'Basic', 'oauth2') }],
    ['GitLab API private token', { 'PRIVATE-TOKEN': 'kgl999opaque' }],
  ])('passes non-versioned capability-like %s credential through unchanged', async (_, headers) => {
    const redeemGitHubSessionCapability = vi.fn();
    const redeemGitLabSessionCapability = vi.fn();
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const request = new Request('https://example.com/resource', { headers });

    await handleOutbound(
      request,
      createEnv(redeemGitHubSessionCapability, redeemGitLabSessionCapability)
    );

    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledWith(request);
  });

  it('continues redeeming legacy capabilities during staged rollout', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'invalid_capability',
    });
    const redeemGitLabSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'invalid_capability',
    });
    const env = createEnv(redeemGitHubSessionCapability, redeemGitLabSessionCapability);

    await handleOutbound(
      new Request('https://github.com/acme/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: basicCredential(LEGACY_CAPABILITY) },
      }),
      env
    );
    await handleOutbound(
      new Request('https://gitlab.com/api/v4/projects', {
        headers: { Authorization: `Bearer ${LEGACY_GITLAB_CAPABILITY}` },
      }),
      env
    );

    expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
      capability: LEGACY_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'GET',
      requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
    });
    expect(redeemGitLabSessionCapability).toHaveBeenCalledWith({
      capability: LEGACY_GITLAB_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'GET',
      requestUrl: 'https://gitlab.com/api/v4/projects',
    });
  });

  it.each([
    basicCredential(CAPABILITY, 'bAsIc', 'oauth2'),
    basicCredential(GITLAB_CAPABILITY, 'BaSiC', 'x-access-token'),
  ])(
    'fails closed without forwarding a cross-provider Basic capability carrier: %s',
    async authorization => {
      const redeemGitHubSessionCapability = vi.fn();
      const redeemGitLabSessionCapability = vi.fn();
      const forward = vi.fn();
      vi.stubGlobal('fetch', forward);

      const response = await handleOutbound(
        new Request('https://example.com/resource', { headers: { Authorization: authorization } }),
        createEnv(redeemGitHubSessionCapability, redeemGitLabSessionCapability)
      );

      expect(response.status).toBe(502);
      expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
      expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it('fails closed without forwarding a GitHub capability in PRIVATE-TOKEN', async () => {
    const redeemGitHubSessionCapability = vi.fn();
    const redeemGitLabSessionCapability = vi.fn();
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      new Request('https://example.com/resource', {
        headers: { 'PRIVATE-TOKEN': ` \t${CAPABILITY}\t ` },
      }),
      createEnv(redeemGitHubSessionCapability, redeemGitLabSessionCapability)
    );

    expect(response.status).toBe(502);
    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    ['GitHub Git Basic', { Authorization: basicCredential('kgh42.opaque') }],
    ['GitHub API bearer', { Authorization: 'Bearer kgh42.opaque' }],
    ['GitLab Git Basic', { Authorization: basicCredential('kgl3.opaque', 'Basic', 'oauth2') }],
    ['GitLab API bearer', { Authorization: 'Bearer kgl42.opaque' }],
    ['GitLab API private token', { 'PRIVATE-TOKEN': 'kgl999.opaque' }],
  ])(
    'fails closed without forwarding an unsupported future %s capability version',
    async (_, headers) => {
      const redeemGitHubSessionCapability = vi.fn();
      const redeemGitLabSessionCapability = vi.fn();
      const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
      vi.stubGlobal('fetch', forward);

      const response = await handleOutbound(
        new Request('https://example.com/resource', { headers }),
        createEnv(redeemGitHubSessionCapability, redeemGitLabSessionCapability)
      );

      expect(response.status).toBe(502);
      expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
      expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it('fails closed without forwarding a GitHub capability sent to an unrelated host', async () => {
    const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'upstream_host_not_allowed',
    });
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      new Request('https://example.com/resource', {
        headers: { Authorization: `Bearer ${CAPABILITY}` },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
      capability: CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'GET',
      requestUrl: 'https://example.com/resource',
    });
    expect(response.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    `Basic   ${Buffer.from(`x-access-token:${CAPABILITY}`).toString('base64')}`,
    `token   ${CAPABILITY}`,
    `Bearer   ${CAPABILITY}`,
    `Basic\t${Buffer.from(`x-access-token:${CAPABILITY}`).toString('base64')}`,
    `token \t ${CAPABILITY}`,
    `Bearer\t \t${CAPABILITY}`,
  ])(
    'fails closed without forwarding a whitespace-separated capability credential: %s',
    async authorization => {
      const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
        success: false,
        reason: 'upstream_host_not_allowed',
      });
      const forward = vi.fn();
      vi.stubGlobal('fetch', forward);

      const response = await handleOutbound(
        new Request('https://example.com/resource', { headers: { Authorization: authorization } }),
        createEnv(redeemGitHubSessionCapability)
      );

      expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
        capability: CAPABILITY,
        outboundContainerId: OUTBOUND_CONTEXT.containerId,
        requestMethod: 'GET',
        requestUrl: 'https://example.com/resource',
      });
      expect(response.status).toBe(502);
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it('fails closed without forwarding when redemption fails or throws', async () => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const request = () =>
      new Request('https://github.com/acme/repo.git/info/refs?service=git-upload-pack', {
        headers: { Authorization: basicCredential(CAPABILITY) },
      });
    const rejected = await handleOutbound(
      request(),
      createEnv(vi.fn().mockResolvedValue({ success: false, reason: 'expired_capability' }))
    );
    const thrown = await handleOutbound(
      request(),
      createEnv(vi.fn().mockRejectedValue(new Error('RPC unavailable')))
    );

    expect(rejected.status).toBe(502);
    expect(thrown.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('handleManagedScmOutbound GitLab authorization', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('redeems GitLab Git and LFS Basic capabilities with exact method and URL', async () => {
    const redeemGitLabSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      headers: { authorization: REDEEMED_GITLAB_AUTHORIZATION },
    });
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const urls = [
      'https://gitlab.example.com/acme/platform/repo.git/info/refs?service=git-upload-pack',
      'https://gitlab.example.com/acme/platform/repo.git/info/lfs/objects/batch',
    ];

    for (const [index, url] of urls.entries()) {
      await handleOutbound(
        new Request(url, {
          method: index === 0 ? 'GET' : 'POST',
          headers: { Authorization: basicCredential(GITLAB_CAPABILITY, 'bAsIc', 'oauth2') },
          ...(index === 0 ? {} : { body: '{}' }),
        }),
        createEnv(vi.fn(), redeemGitLabSessionCapability)
      );
    }

    expect(redeemGitLabSessionCapability).toHaveBeenNthCalledWith(1, {
      capability: GITLAB_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'GET',
      requestUrl: urls[0],
    });
    expect(redeemGitLabSessionCapability).toHaveBeenNthCalledWith(2, {
      capability: GITLAB_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'POST',
      requestUrl: urls[1],
    });
    const forwarded = forward.mock.calls[1]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBe(REDEEMED_GITLAB_AUTHORIZATION);
    expect(forwarded.redirect).toBe('manual');
  });

  it.each([
    ['Authorization', `bEaReR\t ${GITLAB_CAPABILITY}`],
    ['PRIVATE-TOKEN', ` \t${GITLAB_CAPABILITY}\t `],
  ])('redeems mixed-case whitespace-separated GitLab API %s capabilities', async (name, value) => {
    const redeemGitLabSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      headers: { authorization: 'Bearer upstream-token' },
    });
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);

    await handleOutbound(
      new Request('https://gitlab.com/api/v4/projects/1/merge_requests', {
        method: 'POST',
        headers: { [name]: value },
        body: '{}',
      }),
      createEnv(vi.fn(), redeemGitLabSessionCapability)
    );

    expect(redeemGitLabSessionCapability).toHaveBeenCalledWith({
      capability: GITLAB_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'POST',
      requestUrl: 'https://gitlab.com/api/v4/projects/1/merge_requests',
    });
    const forwarded = forward.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBe('Bearer upstream-token');
    expect(forwarded.headers.get('PRIVATE-TOKEN')).toBeNull();
    expect(forwarded.redirect).toBe('manual');
  });

  it('redeems a GitLab PRIVATE-TOKEN capability to only the raw upstream project token', async () => {
    const redeemGitLabSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      headers: { 'PRIVATE-TOKEN': 'project-access-token' },
    });
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);

    await handleOutbound(
      new Request('https://gitlab.com/api/v4/projects/42/merge_requests', {
        method: 'POST',
        headers: { 'PRIVATE-TOKEN': GITLAB_CAPABILITY },
        body: '{}',
      }),
      createEnv(vi.fn(), redeemGitLabSessionCapability)
    );

    expect(redeemGitLabSessionCapability).toHaveBeenCalledWith({
      capability: GITLAB_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'POST',
      requestUrl: 'https://gitlab.com/api/v4/projects/42/merge_requests',
    });
    const forwarded = forward.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBeNull();
    expect(forwarded.headers.get('PRIVATE-TOKEN')).toBe('project-access-token');
    expect(forwarded.headers.get('PRIVATE-TOKEN')).not.toBe(GITLAB_CAPABILITY);
    expect(forwarded.redirect).toBe('manual');
  });

  it('fails closed for conflicting managed GitLab API headers', async () => {
    const redeemGitLabSessionCapability = vi.fn();
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      new Request('https://gitlab.com/api/v4/user', {
        headers: {
          Authorization: `Bearer ${GITLAB_CAPABILITY}`,
          'PRIVATE-TOKEN': 'kgl1.different',
        },
      }),
      createEnv(vi.fn(), redeemGitLabSessionCapability)
    );

    expect(response.status).toBe(502);
    expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([`Bearer ${GITLAB_CAPABILITY}`, basicCredential(GITLAB_CAPABILITY, 'Basic', 'oauth2')])(
    'redeems matching duplicate GitLab carriers once: %s',
    async authorization => {
      const redeem = vi.fn().mockResolvedValue({
        success: true,
        headers: { 'PRIVATE-TOKEN': 'upstream-project-token' },
      });
      const forward = vi.fn(async (_request: Request) => new Response('forwarded'));
      vi.stubGlobal('fetch', forward);

      await handleOutbound(
        new Request('https://gitlab.com/api/v4/projects/acme%2Frepo/issues', {
          headers: { Authorization: authorization, 'PRIVATE-TOKEN': GITLAB_CAPABILITY },
        }),
        createEnv(vi.fn(), redeem)
      );

      expect(redeem).toHaveBeenCalledOnce();
      expect(forward).toHaveBeenCalledOnce();
      expect(forward.mock.calls[0]?.[0].headers.get('Authorization')).toBeNull();
      expect(forward.mock.calls[0]?.[0].headers.get('PRIVATE-TOKEN')).toBe(
        'upstream-project-token'
      );
    }
  );

  it.each([
    `token ${GITLAB_CAPABILITY}`,
    `ToKeN   ${GITLAB_CAPABILITY}`,
    `TOKEN\t \t${GITLAB_CAPABILITY}`,
    basicCredential(GITLAB_CAPABILITY, 'Basic', 'x-access-token'),
  ])(
    'fails closed without forwarding a GitLab capability in unsupported authorization carrier: %s',
    async authorization => {
      const redeemGitLabSessionCapability = vi.fn();
      const forward = vi.fn();
      vi.stubGlobal('fetch', forward);

      const response = await handleOutbound(
        new Request('https://example.com/resource', { headers: { Authorization: authorization } }),
        createEnv(vi.fn(), redeemGitLabSessionCapability)
      );

      expect(response.status).toBe(502);
      expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it('fails closed without forwarding a GitLab capability sent to an arbitrary host', async () => {
    const redeemGitLabSessionCapability = vi.fn().mockResolvedValue({
      success: false,
      reason: 'upstream_origin_not_allowed',
    });
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      new Request('https://example.com/resource', {
        headers: { Authorization: `Bearer ${GITLAB_CAPABILITY}` },
      }),
      createEnv(vi.fn(), redeemGitLabSessionCapability)
    );

    expect(response.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });

  it('fails closed without forwarding when GitLab redemption rejects or throws', async () => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);
    const request = () =>
      new Request('https://gitlab.com/api/v4/user', {
        headers: { Authorization: `Bearer ${GITLAB_CAPABILITY}` },
      });

    const rejected = await handleOutbound(
      request(),
      createEnv(
        vi.fn(),
        vi.fn().mockResolvedValue({ success: false, reason: 'invalid_capability' })
      )
    );
    const thrown = await handleOutbound(
      request(),
      createEnv(vi.fn(), vi.fn().mockRejectedValue(new Error('RPC unavailable')))
    );

    expect(rejected.status).toBe(502);
    expect(thrown.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });

  it('returns a clean 502 when GitLab upstream forwarding rejects', async () => {
    const redeemGitLabSessionCapability = vi.fn().mockResolvedValue({
      success: true,
      headers: { authorization: 'Bearer upstream-token' },
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network unavailable')));

    const response = await handleOutbound(
      new Request('https://gitlab.com/api/v4/user', {
        headers: { Authorization: `Bearer ${GITLAB_CAPABILITY}` },
      }),
      createEnv(vi.fn(), redeemGitLabSessionCapability)
    );

    expect(response.status).toBe(502);
  });

  it.each([
    { headers: [['PRIVATE-TOKEN', 'explicit-profile-token']] },
    { headers: [['Authorization', 'Bearer explicit-profile-token']] },
  ])('passes explicit raw GitLab credentials through unchanged', async ({ headers }) => {
    const redeemGitLabSessionCapability = vi.fn();
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const request = new Request('https://gitlab.com/api/v4/user', { headers });

    await handleOutbound(request, createEnv(vi.fn(), redeemGitLabSessionCapability));

    expect(redeemGitLabSessionCapability).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledWith(request);
  });
});

describe('handleManagedScmOutbound API authorization', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['token', 'TOKEN', 'Bearer', 'bEaReR'])(
    'redeems managed `%s` GH_TOKEN requests',
    async scheme => {
      const redeemGitHubSessionCapability = vi.fn().mockResolvedValue({
        success: true,
        authorization: 'Bearer upstream-token',
      });
      const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
      vi.stubGlobal('fetch', forward);

      await handleOutbound(
        new Request('https://api.github.com/repos/acme/repo/issues/1/comments', {
          method: 'POST',
          headers: { Authorization: `${scheme} ${CAPABILITY}` },
          body: '{}',
        }),
        createEnv(redeemGitHubSessionCapability)
      );

      expect(redeemGitHubSessionCapability).toHaveBeenCalledWith({
        capability: CAPABILITY,
        outboundContainerId: OUTBOUND_CONTEXT.containerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/repos/acme/repo/issues/1/comments',
      });
      const forwarded = forward.mock.calls[0]?.[0] as Request;
      expect(forwarded.headers.get('Authorization')).toBe('Bearer upstream-token');
      expect(forwarded.redirect).toBe('manual');
    }
  );

  it('passes explicit profile authorization through without redemption', async () => {
    const redeemGitHubSessionCapability = vi.fn();
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);

    await handleOutbound(
      new Request('https://api.github.com/user', {
        headers: { Authorization: 'token explicit-profile-token' },
      }),
      createEnv(redeemGitHubSessionCapability)
    );

    expect(redeemGitHubSessionCapability).not.toHaveBeenCalled();
    const forwarded = forward.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('Authorization')).toBe('token explicit-profile-token');
  });

  it('fails closed without forwarding when managed API redemption is rejected', async () => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      new Request('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${CAPABILITY}` },
      }),
      createEnv(vi.fn().mockResolvedValue({ success: false, reason: 'invalid_capability' }))
    );

    expect(response.status).toBe(502);
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('handleManagedScmOutbound keeps sandbox traffic on the provider route', () => {
  const ORGANIZATION = '11111111-1111-4111-8111-111111111111';

  function routeEnv(redeem: ReturnType<typeof vi.fn>): Cloudflare.Env {
    return {
      GIT_TOKEN_SERVICE: { redeemGitHubSessionCapability: redeem },
      // Present so a regression that re-enables shared egress would have everything it needs.
      GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
      STS: { mintTokens: vi.fn() },
    } as unknown as Cloudflare.Env;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends a managed container API request to the direct provider fetch', async () => {
    const directFetch = vi.fn(async (_input: RequestInfo | URL) => new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const sts = { mintTokens: vi.fn() };
    const redeem = vi.fn().mockResolvedValue({
      success: true,
      authorization: 'Bearer upstream-token',
      installationId: '123',
      source: 'installation',
      appType: 'standard',
      // A stale result from before the route field was removed must not divert the request.
      egress: { route: 'shared', organizationId: ORGANIZATION },
    });

    const response = await handleOutbound(
      new Request('https://api.github.com/repos/acme/repo/pulls/42', {
        headers: { Authorization: `Bearer ${CAPABILITY}` },
      }),
      {
        GIT_TOKEN_SERVICE: { redeemGitHubSessionCapability: redeem },
        GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
        STS: sts,
      } as unknown as Cloudflare.Env
    );

    expect(await response.text()).toBe('direct');
    expect(directFetch).toHaveBeenCalledOnce();
    const forwarded = directFetch.mock.calls[0]?.[0] as Request;
    expect(forwarded.url).toBe('https://api.github.com/repos/acme/repo/pulls/42');
    expect(forwarded.headers.get('authorization')).toBe('Bearer upstream-token');
    expect(sts.mintTokens).not.toHaveBeenCalled();
  });

  it('leaves an unmanaged container request unchanged', async () => {
    const directFetch = vi.fn(async () => new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const redeem = vi.fn();

    const response = await handleOutbound(
      new Request('https://example.com/anything'),
      routeEnv(redeem)
    );

    expect(await response.text()).toBe('direct');
    expect(redeem).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it('rejects an already-aborted managed request before minting the STS token', async () => {
    const directFetch = vi.fn(async () => new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const sts = { mintTokens: vi.fn() };
    const redeem = vi.fn();
    const controller = new AbortController();
    const reason = new Error('caller already aborted');
    controller.abort(reason);
    const request = new Request('https://api.github.com/repos/acme/repo/pulls/42', {
      headers: { Authorization: `Bearer ${CAPABILITY}` },
      signal: controller.signal,
    });

    await expect(
      handleOutbound(request, {
        GIT_TOKEN_SERVICE: { redeemGitHubSessionCapability: redeem },
        STS: sts,
        STS_BROKER_CALLER_HMAC_KEY: '0'.repeat(48),
      } as unknown as Cloudflare.Env)
    ).rejects.toBe(reason);
    expect(sts.mintTokens).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
  });
});

describe('handleManagedScmOutbound Bitbucket', () => {
  const BITBUCKET_CAPABILITY = 'kbb1.opaque';
  const REDEEMED_BITBUCKET_AUTHORIZATION = `Basic ${Buffer.from('x-token-auth:upstream-token').toString('base64')}`;

  function bitbucketEnv(
    redeemBitbucketSessionCapability: ReturnType<typeof vi.fn>
  ): Cloudflare.Env {
    return {
      GIT_TOKEN_SERVICE: {
        redeemGitHubSessionCapability: vi.fn(),
        redeemGitLabSessionCapability: vi.fn(),
        redeemBitbucketSessionCapability,
      },
    } as unknown as Cloudflare.Env;
  }

  function bitbucketGitRequest(username = 'x-token-auth'): Request {
    return new Request('https://bitbucket.org/acme/widgets.git/git-upload-pack', {
      method: 'POST',
      headers: { Authorization: basicCredential(BITBUCKET_CAPABILITY, 'Basic', username) },
    });
  }

  it('redeems a Bitbucket capability and forwards with injected auth', async () => {
    const forward = vi.fn().mockResolvedValue(new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    const redeem = vi.fn(async () => ({
      success: true,
      headers: { authorization: REDEEMED_BITBUCKET_AUTHORIZATION },
    }));

    const response = await handleOutbound(bitbucketGitRequest(), bitbucketEnv(redeem));

    expect(response.status).toBe(200);
    expect(redeem).toHaveBeenCalledWith({
      capability: BITBUCKET_CAPABILITY,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      requestMethod: 'POST',
      requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
    });
    const forwardedRequest = forward.mock.calls[0][0] as Request;
    expect(forwardedRequest.headers.get('Authorization')).toBe(REDEEMED_BITBUCKET_AUTHORIZATION);
  });

  it('fails closed when Bitbucket redemption is rejected', async () => {
    const redeem = vi.fn(async () => ({ success: false, reason: 'container_mismatch' }));
    const response = await handleOutbound(bitbucketGitRequest(), bitbucketEnv(redeem));
    expect(response.status).toBe(502);
  });

  it('does not redeem a Bitbucket capability sent under the wrong Basic username', async () => {
    const redeem = vi.fn();
    // A bitbucket capability is only valid git auth under x-token-auth.
    const response = await handleOutbound(
      bitbucketGitRequest('x-access-token'),
      bitbucketEnv(redeem)
    );
    expect(redeem).not.toHaveBeenCalled();
    expect(response.status).toBe(502);
  });
});

describe('handleManagedScmOutbound control-plane aliases', () => {
  const capabilities = {
    github: CAPABILITY,
    gitlab: GITLAB_CAPABILITY,
    bitbucket: 'kbb1.opaque',
  } satisfies Record<Exclude<ControlCredentialPurpose, 'kilo' | 'secret'>, string>;

  function fixture(logicalIds: readonly string[] = ['sbx_1']) {
    const mappedIds = new Set(logicalIds);
    const resolveCredential = vi.fn().mockResolvedValue(null);
    const getByName = vi.fn(() => ({ resolveCredential }));
    const redemptions = {
      github: vi.fn().mockResolvedValue({
        success: true,
        authorization: REDEEMED_GIT_AUTHORIZATION,
      }),
      gitlab: vi.fn().mockResolvedValue({
        success: true,
        headers: { authorization: REDEEMED_GITLAB_AUTHORIZATION },
      }),
      bitbucket: vi.fn().mockResolvedValue({
        success: true,
        headers: { authorization: basicCredential('upstream-token', 'Basic', 'x-token-auth') },
      }),
    };
    const env: Cloudflare.Env = {
      ...createEnv(redemptions.github, redemptions.gitlab),
      GIT_TOKEN_SERVICE: {
        redeemGitHubSessionCapability: redemptions.github,
        redeemGitLabSessionCapability: redemptions.gitlab,
        redeemBitbucketSessionCapability: redemptions.bitbucket,
      } as never,
      SANDBOX_CONTROL: { getByName } as never,
      SANDBOX_CONTAINERS: {
        idFromName: (logicalId: string) => ({
          toString: () =>
            mappedIds.has(logicalId) ? OUTBOUND_CONTEXT.containerId : `container:${logicalId}`,
        }),
        idFromString: (id: string) => id,
        get: () => ({ outboundCredentialTarget: async () => 'sandbox' }),
      } as never,
    };
    const forward = vi.fn(async (_request: Request) => new Response('forwarded'));
    vi.stubGlobal('fetch', forward);
    return { env, resolveCredential, getByName, redemptions, forward };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    [
      {
        success: true,
        authorization: REDEEMED_GIT_AUTHORIZATION,
        readOnly: true,
        source: 'installation',
      },
      200,
    ],
    [{ success: true, authorization: REDEEMED_GIT_AUTHORIZATION, source: 'installation' }, 502],
    [
      { success: true, authorization: REDEEMED_GIT_AUTHORIZATION, readOnly: true, source: 'user' },
      502,
    ],
    [{ success: true, authorization: null, readOnly: true, source: 'installation' }, 502],
  ] as const)(
    'requires attested installation-only GitHub auth in isolated mode: case %#',
    async (redemption, status) => {
      const { env, resolveCredential, redemptions, forward } = fixture();
      resolveCredential.mockResolvedValue({ credential: CAPABILITY });
      redemptions.github.mockResolvedValue(redemption);
      const request = new Request(
        'https://github.com/owner/repo.git/info/refs?service=git-upload-pack',
        {
          headers: {
            Authorization: basicCredential(createControlPlaneCredential('sbx_1', 'github')),
          },
        }
      );
      const response = await handleManagedScmOutbound(request, env, {
        ...OUTBOUND_CONTEXT,
        credentialTarget: 'sandbox',
        requireReadOnlyGitHub: true,
      });
      expect(response.status).toBe(status);
      expect(forward).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      if (status === 200)
        expect(forward.mock.calls[0]?.[0].headers.get('Authorization')).toBe(
          REDEEMED_GIT_AUTHORIZATION
        );
    }
  );

  it.each([CAPABILITY, 'caller-owned-token'])(
    'rejects unbound credentials in isolated mode',
    async credential => {
      const { env, redemptions, forward } = fixture();
      const request = new Request(
        'https://github.com/owner/repo.git/info/refs?service=git-upload-pack',
        {
          headers: { Authorization: basicCredential(credential) },
        }
      );
      const response = await handleManagedScmOutbound(request, env, {
        ...OUTBOUND_CONTEXT,
        credentialTarget: 'sandbox',
        requireReadOnlyGitHub: true,
      });
      expect(response.status).toBe(403);
      expect(redemptions.github).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it.each([
    { purpose: 'github', scheme: 'bEaReR', username: undefined },
    { purpose: 'github', scheme: 'ToKeN', username: undefined },
    { purpose: 'github', scheme: 'bAsIc', username: 'x-access-token' },
    { purpose: 'gitlab', scheme: 'Bearer', username: undefined },
    { purpose: 'gitlab', scheme: 'Basic', username: 'oauth2' },
    { purpose: 'bitbucket', scheme: 'Bearer', username: undefined },
    { purpose: 'bitbucket', scheme: 'token', username: undefined },
    { purpose: 'bitbucket', scheme: 'Basic', username: 'x-token-auth' },
  ] as const)(
    'resolves $purpose aliases carried by $scheme and redeems exactly once',
    async ({ purpose, scheme, username }) => {
      const { env, resolveCredential, getByName, redemptions, forward } = fixture();
      const credential = createControlPlaneCredential('sbx_1', purpose);
      resolveCredential.mockResolvedValue({ credential: capabilities[purpose] });
      const authorization = username
        ? basicCredential(credential, `${scheme}\t `, username)
        : `${scheme}\t ${credential}`;
      const request = new Request('https://example.test:8443/managed/resource?key=query-secret', {
        method: 'POST',
        headers: { Authorization: authorization, Host: 'guest-supplied.invalid' },
        body: 'request-body',
      });

      const response = await handleManagedScmOutbound(request, env, {
        ...OUTBOUND_CONTEXT,
        credentialTarget: 'sandbox',
      });

      expect(response.status).toBe(200);
      expect(getByName).toHaveBeenCalledExactlyOnceWith('sbx_1');
      expect(resolveCredential).toHaveBeenCalledExactlyOnceWith({
        credential,
        outboundContainerId: OUTBOUND_CONTEXT.containerId,
        url: request.url,
        method: request.method,
      });
      expect(redemptions[purpose]).toHaveBeenCalledExactlyOnceWith({
        capability: capabilities[purpose],
        outboundContainerId: OUTBOUND_CONTEXT.containerId,
        requestUrl: request.url,
        requestMethod: request.method,
      });
      for (const [provider, redeem] of Object.entries(redemptions)) {
        if (provider !== purpose) expect(redeem).not.toHaveBeenCalled();
      }
      expect(forward).toHaveBeenCalledOnce();
      const forwarded = forward.mock.calls[0]?.[0];
      expect(forwarded?.headers.get('Authorization')).not.toContain(credential);
      expect(forwarded?.headers.get('Authorization')).not.toContain(capabilities[purpose]);
      expect(forwarded?.headers.get('Host')).toBe('example.test:8443');
      expect(forwarded?.redirect).toBe('manual');
      expect(await forwarded?.text()).toBe('request-body');
      expect(request.headers.get('Authorization')).toBe(authorization);
      const logs = serializedLogCalls();
      expect(logs).not.toContain(credential);
      expect(logs).not.toContain(capabilities[purpose]);
      expect(logs).not.toContain('query-secret');
      expect(logs).not.toContain('upstream-token');
    }
  );

  it('resolves an environment builder alias in its build object, not a sandbox', async () => {
    const environmentId = '11111111-1111-4111-8111-111111111111';
    const { env, getByName, redemptions, forward } = fixture([
      await builderSandboxId(environmentId),
    ]);
    const resolveBuildCredential = vi.fn().mockResolvedValue({ credential: CAPABILITY });
    const getBuild = vi.fn(() => ({ resolveCredential: resolveBuildCredential }));
    const credential = createControlPlaneCredential(
      builderCredentialScope(environmentId),
      'github'
    );
    const request = new Request('https://github.com/o/r.git/info/refs?service=git-upload-pack', {
      headers: { Authorization: basicCredential(credential) },
    });

    const response = await handleManagedScmOutbound(
      request,
      {
        ...env,
        SANDBOX_CONTROL: undefined,
        ENVIRONMENT_BUILD: { getByName: getBuild },
      } as never,
      { ...OUTBOUND_CONTEXT, credentialTarget: 'environment-build' }
    );

    expect(response.status).toBe(200);
    expect(getBuild).toHaveBeenCalledExactlyOnceWith(environmentId);
    expect(resolveBuildCredential).toHaveBeenCalledExactlyOnceWith({
      credential,
      outboundContainerId: OUTBOUND_CONTEXT.containerId,
      url: request.url,
      method: 'GET',
    });
    expect(getByName).not.toHaveBeenCalled();
    expect(redemptions.github).toHaveBeenCalledOnce();
    expect(forward.mock.calls[0]?.[0].headers.get('Authorization')).not.toContain(credential);
  });

  it('rejects a sandbox alias outside the outbound container scope', async () => {
    const { env, resolveCredential, getByName, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_2', 'github');
    resolveCredential.mockResolvedValue({ credential: CAPABILITY });

    const response = await handleManagedScmOutbound(
      new Request('https://example.test/resource', {
        headers: { Authorization: `Bearer ${credential}` },
      }),
      env,
      { ...OUTBOUND_CONTEXT, credentialTarget: 'sandbox' }
    );

    expect(response.status).toBe(502);
    expect(getByName).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('rejects a sandbox alias when the outbound target is a builder', async () => {
    const { env, resolveCredential, getByName, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_1', 'github');
    resolveCredential.mockResolvedValue({ credential: CAPABILITY });

    const response = await handleManagedScmOutbound(
      new Request('https://example.test/resource', {
        headers: { Authorization: `Bearer ${credential}` },
      }),
      env,
      { ...OUTBOUND_CONTEXT, credentialTarget: 'environment-build' }
    );

    expect(response.status).toBe(502);
    expect(getByName).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('resolves a sandbox alias for legacy props using the container record', async () => {
    const { env, resolveCredential, getByName, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_1', 'github');
    resolveCredential.mockResolvedValue({ credential: CAPABILITY });

    const response = await handleManagedScmOutbound(
      new Request('https://example.test/resource', {
        headers: { Authorization: `Bearer ${credential}` },
      }),
      env,
      OUTBOUND_CONTEXT
    );

    expect(response.status).toBe(200);
    expect(getByName).toHaveBeenCalledExactlyOnceWith('sbx_1');
    expect(resolveCredential).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'preserves GitHub attachment uploads through managed authorization (alias=%s)',
    async alias => {
      const { env, resolveCredential, redemptions, forward } = fixture();
      const credential = alias ? createControlPlaneCredential('sbx_1', 'github') : CAPABILITY;
      resolveCredential.mockResolvedValue({ credential: CAPABILITY });
      redemptions.github.mockResolvedValue({
        success: true,
        authorization: 'Bearer upstream-token',
      });
      const url =
        'https://uploads.github.com/user-attachments/assets?content_type=image%2Fpng&name=screenshot.png&repository_id=1145038391';
      const body = new Uint8Array([137, 80, 78, 71, 0, 255]);
      const response = await handleOutbound(
        new Request(url, {
          method: 'POST',
          headers: {
            Authorization: `token ${credential}`,
            'Content-Type': 'image/png',
            'User-Agent': 'GitHub CLI 2.103.3',
          },
          body,
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(resolveCredential).toHaveBeenCalledTimes(alias ? 1 : 0);
      expect(redemptions.github).toHaveBeenCalledExactlyOnceWith({
        capability: CAPABILITY,
        outboundContainerId: OUTBOUND_CONTEXT.containerId,
        requestUrl: url,
        requestMethod: 'POST',
      });
      expect(forward).toHaveBeenCalledOnce();
      const forwarded = forward.mock.calls[0]?.[0];
      if (!forwarded) throw new Error('Expected forwarded attachment request');
      expect(forwarded.url).toBe(url);
      expect(forwarded.method).toBe('POST');
      expect(forwarded.headers.get('Authorization')).toBe('Bearer upstream-token');
      expect(forwarded.headers.get('Content-Type')).toBe('image/png');
      expect(forwarded.redirect).toBe('manual');
      expect(new Uint8Array(await forwarded.arrayBuffer())).toEqual(body);
      expect(serializedLogCalls()).not.toContain(credential);
      expect(serializedLogCalls()).not.toContain('upstream-token');
      expect(serializedLogCalls()).not.toContain('screenshot.png');
    }
  );

  it.each(['repository_mismatch', 'source_unavailable'])(
    'does not forward GitHub attachment bytes when redemption fails with %s',
    async reason => {
      const { env, resolveCredential, redemptions, forward } = fixture();
      const credential = createControlPlaneCredential('sbx_1', 'github');
      resolveCredential.mockResolvedValue({ credential: CAPABILITY });
      redemptions.github.mockResolvedValue({ success: false, reason });

      const response = await handleOutbound(
        new Request('https://uploads.github.com/user-attachments/assets?repository_id=42', {
          method: 'POST',
          headers: { Authorization: `token ${credential}` },
          body: 'attachment-bytes',
        }),
        env
      );

      expect(response.status).toBe(502);
      expect(await response.text()).toBe('GitHub authorization unavailable');
      expect(redemptions.github).toHaveBeenCalledOnce();
      expect(forward).not.toHaveBeenCalled();
      expect(logging.logger.withFields).toHaveBeenCalledWith(
        expect.objectContaining({ failureStage: 'redemption-policy', reason })
      );
    }
  );

  it.each([false, true])(
    'resolves GitLab PRIVATE-TOKEN aliases once with duplicate bearer=%s',
    async duplicate => {
      const { env, resolveCredential, redemptions, forward } = fixture();
      const credential = createControlPlaneCredential('sbx_1', 'gitlab');
      resolveCredential.mockResolvedValue({ credential: GITLAB_CAPABILITY });
      const headers = new Headers({ 'PRIVATE-TOKEN': credential });
      if (duplicate) headers.set('Authorization', `Bearer ${credential}`);

      const response = await handleOutbound(
        new Request('https://gitlab.com/api/v4/projects/1/merge_requests', { headers }),
        env
      );

      expect(response.status).toBe(200);
      expect(resolveCredential).toHaveBeenCalledOnce();
      expect(redemptions.gitlab).toHaveBeenCalledOnce();
      expect(forward.mock.calls[0]?.[0].headers.get('PRIVATE-TOKEN')).toBeNull();
      expect(forward.mock.calls[0]?.[0].headers.get('Authorization')).toBe(
        REDEEMED_GITLAB_AUTHORIZATION
      );
    }
  );

  it.each(['Bearer', 'token'])('never resolves Kilo aliases carried by %s', async scheme => {
    const { env, resolveCredential, getByName, redemptions, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_1', 'kilo');
    const response = await handleOutbound(
      new Request('https://api.kilo.ai/api/profile', {
        headers: { Authorization: `${scheme} ${credential}` },
      }),
      env
    );
    expect(response.status).toBe(502);
    expect(getByName).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
    for (const redeem of Object.values(redemptions)) expect(redeem).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    'kcp1',
    'kcp1.',
    'kcp1-invalid',
    'kcp1.invalid',
    `kcp1.YR.github.${'a'.repeat(64)}`,
    `kcp1.${Buffer.from('../other').toString('base64url')}.github.${'a'.repeat(64)}`,
    `kcp1.${'x'.repeat(10_000)}`,
  ])('never forwards malformed aliases in supported carriers', async credential => {
    const { env, resolveCredential, getByName, redemptions, forward } = fixture();
    const carriers: HeadersInit[] = [
      { Authorization: `Bearer ${credential}` },
      { Authorization: `token ${credential}` },
      { Authorization: basicCredential(credential) },
      { 'PRIVATE-TOKEN': credential },
    ];
    for (const headers of carriers) {
      const response = await handleOutbound(new Request('https://example.test/', { headers }), env);
      expect(response.status).toBe(502);
      expect(await response.text()).toBe('SCM authorization unavailable');
    }
    expect(getByName).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
    for (const redeem of Object.values(redemptions)) expect(redeem).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('rejects noncanonical Basic aliases and aliases in the Basic username', async () => {
    const { env, resolveCredential, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_12', 'github');
    const authorization = basicCredential(credential);
    for (const value of [
      `${authorization}!`,
      authorization.replace(/=+$/, ''),
      basicCredential('unused', 'Basic', credential),
      `Basic ${Buffer.from(credential).toString('base64')}`,
    ]) {
      const response = await handleOutbound(
        new Request('https://example.test/', { headers: { Authorization: value } }),
        env
      );
      expect(response.status).toBe(502);
    }
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('rejects unsupported or conflicting alias carriers before resolution', async () => {
    const { env, resolveCredential, forward } = fixture();
    const github = createControlPlaneCredential('sbx_1', 'github');
    const gitlab = createControlPlaneCredential('sbx_1', 'gitlab');
    const carriers: HeadersInit[] = [
      { Authorization: basicCredential(github, 'Basic', 'oauth2') },
      { Authorization: `token ${gitlab}` },
      { 'PRIVATE-TOKEN': github },
      { Authorization: `Bearer ${github}`, 'PRIVATE-TOKEN': gitlab },
      {
        Authorization: `Bearer ${gitlab}`,
        'PRIVATE-TOKEN': createControlPlaneCredential('sbx_1', 'gitlab'),
      },
      { Authorization: `Bearer ${gitlab}`, 'PRIVATE-TOKEN': GITLAB_CAPABILITY },
    ];
    for (const headers of carriers) {
      const response = await handleOutbound(new Request('https://example.test/', { headers }), env);
      expect(response.status).toBe(502);
    }
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it.each(['github', 'gitlab', 'bitbucket'] as const)(
    'rejects raw, recursive, legacy, malformed, and cross-purpose %s resolution results',
    async purpose => {
      const { env, resolveCredential, redemptions, forward } = fixture();
      const credential = createControlPlaneCredential('sbx_1', purpose);
      const otherCapabilities = Object.entries(capabilities)
        .filter(([provider]) => provider !== purpose)
        .map(([, capability]) => ({ credential: capability }));
      for (const resolved of [
        null,
        undefined,
        'raw-upstream-token',
        {},
        { credential: null },
        { credential: 'raw-upstream-token' },
        { credential: 'Bearer raw-upstream-token' },
        { credential },
        { credential: 'kgh1.legacy' },
        { credential: 'kgl1.legacy' },
        { credential: 'kka2.future' },
        { credential: capabilities[purpose], organizationId: 42 },
        { credential: capabilities[purpose].slice(0, 5) },
        { credential: `${capabilities[purpose]} secret` },
        ...otherCapabilities,
      ]) {
        resolveCredential.mockResolvedValue(resolved);
        const response = await handleOutbound(
          new Request('https://example.test/', {
            headers: { Authorization: `Bearer ${credential}` },
          }),
          env
        );
        expect(response.status).toBe(502);
        expect(await response.text()).toBe('SCM authorization unavailable');
      }
      for (const redeem of Object.values(redemptions)) expect(redeem).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    }
  );

  it('fails closed when the control namespace or resolution RPC is unavailable', async () => {
    const { env, resolveCredential, getByName, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_1', 'github');
    for (const control of [undefined, {}, { getByName: () => ({}) }]) {
      const response = await handleOutbound(
        new Request('https://api.github.com/user', {
          headers: { Authorization: `Bearer ${credential}` },
        }),
        { ...env, SANDBOX_CONTROL: control } as never
      );
      expect(response.status).toBe(502);
      expect(await response.text()).toBe('SCM authorization unavailable');
    }
    expect(getByName).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it.each(['lookup', 'resolution', 'retry-exhausted'] as const)(
    'fails closed and sanitizes %s errors without an application retry',
    async failure => {
      const { env, resolveCredential, getByName, redemptions, forward } = fixture();
      const credential = createControlPlaneCredential('sbx_1', 'github');
      const error = Object.assign(new Error(`sensitive-error ${credential} upstream-secret`), {
        retryable: failure === 'retry-exhausted',
      });
      vi.stubGlobal('scheduler', { wait: vi.fn().mockResolvedValue(undefined) });
      if (failure === 'lookup')
        getByName.mockImplementation(() => {
          throw error;
        });
      else resolveCredential.mockRejectedValue(error);

      const response = await handleOutbound(
        new Request('https://api.github.com/user', {
          headers: { Authorization: `Bearer ${credential}` },
        }),
        env
      );

      expect(response.status).toBe(502);
      expect(await response.text()).toBe('SCM authorization unavailable');
      expect(getByName).toHaveBeenCalledTimes(1);
      for (const redeem of Object.values(redemptions)) expect(redeem).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
      const logs = serializedLogCalls();
      expect(logs).not.toContain(credential);
      expect(logs).not.toContain('upstream-secret');
      expect(logs).not.toContain('sensitive-error');
    }
  );

  it('fails closed after one retryable resolution failure without duplicating broker redemption', async () => {
    const { env, resolveCredential, getByName, redemptions, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_1', 'github');
    vi.stubGlobal('scheduler', { wait: vi.fn().mockResolvedValue(undefined) });
    resolveCredential
      .mockRejectedValueOnce(Object.assign(new Error(credential), { retryable: true }))
      .mockResolvedValueOnce({ credential: CAPABILITY });

    const response = await handleOutbound(
      new Request('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${credential}` },
      }),
      env
    );

    expect(response.status).toBe(502);
    expect(getByName).toHaveBeenCalledTimes(1);
    expect(resolveCredential).toHaveBeenCalledTimes(1);
    expect(redemptions.github).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(serializedLogCalls()).not.toContain(credential);
  });

  it('does not bypass the existing broker when a resolved capability is rejected', async () => {
    const { env, resolveCredential, redemptions, forward } = fixture();
    const credential = createControlPlaneCredential('sbx_1', 'github');
    resolveCredential.mockResolvedValue({ credential: CAPABILITY });
    redemptions.github.mockResolvedValue({ success: false, reason: 'upstream_not_allowed' });

    const response = await handleOutbound(
      new Request('https://untrusted.test/', {
        headers: { Authorization: `Bearer ${credential}` },
      }),
      env
    );

    expect(response.status).toBe(502);
    expect(resolveCredential).toHaveBeenCalledOnce();
    expect(redemptions.github).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('handleManagedScmOutbound bounded GitHub git rate-limit retry', () => {
  const FAKE_NOW = Date.parse('2026-01-01T00:00:00.000Z');
  const GITHUB_GIT_GET_URL = 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack';
  const GITHUB_GIT_POST_URL = 'https://github.com/acme/repo.git/git-upload-pack';

  function githubRedeem() {
    return vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
  }

  function githubGitGetRequest(): Request {
    return new Request(GITHUB_GIT_GET_URL, {
      headers: { Authorization: basicCredential(CAPABILITY) },
    });
  }

  function githubGitPostRequest(body: BodyInit): Request {
    return new Request(GITHUB_GIT_POST_URL, {
      method: 'POST',
      headers: { Authorization: basicCredential(CAPABILITY) },
      body,
    });
  }

  function resetHeader(delaySeconds: number): Record<string, string> {
    return { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + delaySeconds) };
  }

  function stubResponseSequence(factories: ReadonlyArray<() => Response>) {
    let index = 0;
    const fetchMock = vi.fn(async (_request: Request): Promise<Response> => {
      const factory = factories[Math.min(index, factories.length - 1)];
      index += 1;
      return factory ? factory() : new Response(null, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function settle<T>(pending: Promise<T>): Promise<T> {
    await vi.runAllTimersAsync();
    return pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.setSystemTime(FAKE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits the retry-after delta-seconds delay before re-issuing', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: { 'retry-after': '30' } }),
      () => new Response('ok', { status: 200 }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(GITHUB_RATE_LIMIT_MAX_RETRY_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('waits the retry-after HTTP-date delay before re-issuing', async () => {
    const retryAfter = new Date(FAKE_NOW + 30_000).toUTCString();
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: { 'retry-after': retryAfter } }),
      () => new Response('ok', { status: 200 }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(GITHUB_RATE_LIMIT_MAX_RETRY_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('clamps an oversized retry-after to the per-wait maximum', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: { 'retry-after': '999999' } }),
      () => new Response('ok', { status: 200 }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(GITHUB_RATE_LIMIT_MAX_RETRY_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('waits the observed retry-after value rather than the per-wait maximum', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: { 'retry-after': '7' } }),
      () => new Response('ok', { status: 200 }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(6_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('re-issues repeatedly while the observed resets fit the total-wait budget', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: resetHeader(5) }),
      () => new Response('rate limited', { status: 429, headers: resetHeader(5) }),
      () => new Response('ok', { status: 200 }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('returns the 429 when the next observed wait exceeds the remaining budget', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: resetHeader(25) }),
      () => new Response('rate limited', { status: 429, headers: resetHeader(25) }),
      () => new Response('rate limited', { status: 429, headers: resetHeader(20) }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(pending).resolves.toMatchObject({ status: 429 });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stops at the attempt cap and returns the final 429', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await expect(settle(pending)).resolves.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1 + GITHUB_RATE_LIMIT_MAX_RETRY_ATTEMPTS);
  });

  it('retries immediately when the observed delay is zero', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }),
      () => new Response('ok', { status: 200 }),
    ]);
    const pending = handleOutbound(githubGitGetRequest(), createEnv(githubRedeem()));

    await expect(settle(pending)).resolves.toMatchObject({ status: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('replays an eligible POST body byte-for-byte on retry', async () => {
    const binaryBody = new Uint8Array([0x00, 0xff, 0x50, 0x41, 0x43, 0x4b, 0x0a, 0x80, 0x7f]);
    const seen: Uint8Array[] = [];
    const fetchMock = vi.fn(async (request: Request): Promise<Response> => {
      seen.push(new Uint8Array(await request.arrayBuffer()));
      if (seen.length === 1) {
        return new Response('rate limited', { status: 429, headers: resetHeader(5) });
      }
      return new Response('ok', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = handleOutbound(githubGitPostRequest(binaryBody), createEnv(githubRedeem()));

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ status: 200 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(Array.from(seen[0] ?? [])).toEqual(Array.from(binaryBody));
    expect(Array.from(seen[1] ?? [])).toEqual(Array.from(binaryBody));
  });

  it('replays an eligible POST of exactly 1 MiB byte-for-byte', async () => {
    const body = new Uint8Array(1_048_576).fill(0xa5);
    body[body.length - 1] = 0x3f;
    const forwardedBodies: Uint8Array[] = [];
    const fetchMock = vi.fn(async (request: Request) => {
      forwardedBodies.push(new Uint8Array(await request.arrayBuffer()));
      return forwardedBodies.length === 1
        ? new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
        : new Response('ok');
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await settle(
      handleOutbound(githubGitPostRequest(body), createEnv(githubRedeem()))
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(forwardedBodies).toHaveLength(2);
    for (const forwardedBody of forwardedBodies) {
      expect(Buffer.from(forwardedBody).equals(Buffer.from(body))).toBe(true);
    }
  });

  it('forwards an over-cap eligible POST once and returns its response', async () => {
    const overCapBody = new Uint8Array(1_048_577);
    const fetchMock = vi.fn(async (request: Request): Promise<Response> => {
      await request.arrayBuffer();
      return new Response('ok', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await settle(
      handleOutbound(githubGitPostRequest(overCapBody), createEnv(githubRedeem()))
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry an over-cap eligible POST that receives a 429', async () => {
    const overCapBody = new Uint8Array(1_048_577);
    const fetchMock = vi.fn(async (request: Request): Promise<Response> => {
      await request.arrayBuffer();
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '7' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await settle(
      handleOutbound(githubGitPostRequest(overCapBody), createEnv(githubRedeem()))
    );

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const excludedRequests: ReadonlyArray<[string, () => Request]> = [
    [
      'POST git-receive-pack',
      () =>
        new Request('https://github.com/acme/repo.git/git-receive-pack', {
          method: 'POST',
          headers: { Authorization: basicCredential(CAPABILITY) },
          body: 'pack-body',
        }),
    ],
    [
      'GET info/refs for git-receive-pack',
      () =>
        new Request('https://github.com/acme/repo.git/info/refs?service=git-receive-pack', {
          headers: { Authorization: basicCredential(CAPABILITY) },
        }),
    ],
    [
      'GitHub API route',
      () =>
        new Request('https://api.github.com/repos/acme/repo', {
          headers: { Authorization: `Bearer ${CAPABILITY}` },
        }),
    ],
  ];

  it.each(excludedRequests)(
    'does not retry %s even with an observable reset',
    async (_label, makeRequest) => {
      const fetchMock = stubResponseSequence([
        () => new Response('rate limited', { status: 429, headers: { 'retry-after': '30' } }),
      ]);

      const response = await settle(handleOutbound(makeRequest(), createEnv(githubRedeem())));

      expect(response.status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );

  it('does not retry an eligible read route without an observable reset', async () => {
    const fetchMock = stubResponseSequence([() => new Response('rate limited', { status: 429 })]);

    const response = await settle(handleOutbound(githubGitGetRequest(), createEnv(githubRedeem())));

    expect(response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry an initial 403', async () => {
    const fetchMock = stubResponseSequence([
      () => new Response('forbidden', { status: 403, headers: { 'retry-after': '30' } }),
    ]);

    const response = await settle(handleOutbound(githubGitGetRequest(), createEnv(githubRedeem())));

    expect(response.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces the existing 502 when a retry forward fails', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (_request: Request): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      throw new Error('network unavailable');
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await settle(handleOutbound(githubGitGetRequest(), createEnv(githubRedeem())));

    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('handleManagedScmOutbound container outbound body limit', () => {
  const RECEIVE_PACK_URL = 'https://github.com/acme/repo.git/git-receive-pack';
  const BODY_LIMIT_BYTES = 104_857_600;
  const PACK_BODY = 'synthetic-git-pack';

  function githubRedeem() {
    return vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
    });
  }

  function receivePackRequest(contentLength: number): Request {
    return new Request(RECEIVE_PACK_URL, {
      method: 'POST',
      headers: {
        Authorization: basicCredential(CAPABILITY),
        'Content-Type': 'application/x-git-receive-pack-request',
        'Content-Length': String(contentLength),
      },
      body: PACK_BODY,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('names the container outbound limit when a declared push body exceeds it', async () => {
    const forward = vi.fn().mockResolvedValue(new Response(null, { status: 413 }));
    vi.stubGlobal('fetch', forward);

    const response = await handleOutbound(
      receivePackRequest(BODY_LIMIT_BYTES + 1),
      createEnv(githubRedeem())
    );

    expect(response.status).toBe(413);
    expect(await response.text()).toContain(
      `the container outbound request-body limit of ${BODY_LIMIT_BYTES} bytes (100 MiB)`
    );
    expect(logging.logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Managed SCM push body rejected at the container outbound limit'
    );
    expect(logging.logger.withFields).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        route: 'git-receive-pack',
        method: 'POST',
        failureStage: 'container-outbound-body-limit',
        upstreamStatus: 413,
        bodyLimitBytes: BODY_LIMIT_BYTES,
        declaredBodyBytes: BODY_LIMIT_BYTES + 1,
        forwardedBodyBytes: null,
      })
    );
  });

  it('keeps the shared upstream line for a 413 with a small push body', async () => {
    const upstream = new Response('synthetic upstream body', { status: 413 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));

    const response = await handleOutbound(
      receivePackRequest(Buffer.byteLength(PACK_BODY)),
      createEnv(githubRedeem())
    );

    expect(response).toBe(upstream);
    expect(await response.text()).toBe('synthetic upstream body');
    expect(logging.logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Managed SCM upstream error response'
    );
    expect(logging.logger.withFields).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ upstreamStatus: 413 })
    );
    const fields = JSON.stringify(logging.logger.withFields.mock.calls);
    expect(fields).not.toContain('bodyLimitBytes');
    expect(fields).not.toContain('container-outbound-body-limit');
  });

  it('leaves a non-push managed 413 unchanged above the same limit', async () => {
    const upstream = new Response('synthetic lfs rejection', { status: 413 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));

    const response = await handleOutbound(
      new Request('https://github.com/acme/repo.git/info/lfs/objects/batch', {
        method: 'POST',
        headers: {
          Authorization: basicCredential(CAPABILITY),
          'Content-Type': 'application/vnd.git-lfs+json',
          'Content-Length': String(BODY_LIMIT_BYTES + 1),
        },
        body: '{"operation":"upload"}',
      }),
      createEnv(githubRedeem())
    );

    expect(response).toBe(upstream);
    expect(await response.text()).toBe('synthetic lfs rejection');
    expect(logging.logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Managed SCM upstream error response'
    );
    expect(logging.logger.withFields).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ route: 'git-lfs', upstreamStatus: 413 })
    );
    const fields = JSON.stringify(logging.logger.withFields.mock.calls);
    expect(fields).not.toContain('bodyLimitBytes');
    expect(fields).not.toContain('container-outbound-body-limit');
  });
});

describe('isolated repository GitHub outbound resilience', () => {
  const SANDBOX_ID = 'sbx_1';
  const REPOSITORY = 'owner/repo';
  const GITHUB_GET_URL = 'https://github.com/owner/repo.git/info/refs?service=git-upload-pack';
  const GITHUB_POST_URL = 'https://github.com/owner/repo.git/git-upload-pack';
  const CREDENTIAL = createControlPlaneCredential(SANDBOX_ID, 'github');

  function fixture(
    resolveCredential: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({
      credential: CAPABILITY,
    })
  ) {
    const redeem = vi.fn().mockResolvedValue({
      success: true,
      authorization: REDEEMED_GIT_AUTHORIZATION,
      readOnly: true,
      source: 'installation',
    });
    const env = {
      GIT_TOKEN_SERVICE: { redeemGitHubSessionCapability: redeem },
      SANDBOX_CONTROL: { getByName: vi.fn(() => ({ resolveCredential })) },
      SANDBOX_CONTAINERS: {
        idFromName: (id: string) => ({
          toString: () => (id === SANDBOX_ID ? OUTBOUND_CONTEXT.containerId : `container:${id}`),
        }),
        idFromString: (id: string) => id,
        get: () => ({ outboundCredentialTarget: async () => 'sandbox' }),
      },
    } as unknown as Parameters<typeof isolatedRepositoryOutbound>[0]['env'];
    return {
      resolveCredential,
      redeem,
      outbound: (request: Request) =>
        isolatedRepositoryOutbound({
          request,
          env,
          ctx: { waitUntil() {} },
          containerId: OUTBOUND_CONTEXT.containerId,
          sandboxId: SANDBOX_ID,
          repository: REPOSITORY,
        }),
    };
  }

  function githubGetRequest(signal?: AbortSignal): Request {
    return new Request(GITHUB_GET_URL, {
      headers: { Authorization: basicCredential(CREDENTIAL) },
      ...(signal ? { signal } : {}),
    });
  }

  function githubPostRequest(body: BodyInit, signal?: AbortSignal): Request {
    return new Request(GITHUB_POST_URL, {
      method: 'POST',
      headers: {
        Authorization: basicCredential(CREDENTIAL),
        'Content-Type': 'application/x-git-upload-pack-request',
      },
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async function flushMicrotasks(): Promise<void> {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const withheldHeaderRequests: ReadonlyArray<[string, () => Request]> = [
    ['GET', () => githubGetRequest()],
    ['POST', () => githubPostRequest('synthetic-upload-pack')],
  ];
  it.each(withheldHeaderRequests)(
    'returns 504 when an isolated GitHub %s request withholds headers until the deadline',
    async (_method, makeRequest) => {
      const canceled = vi.fn();
      const late = Promise.withResolvers<Response>();
      const called = Promise.withResolvers<void>();
      const fetchMock = vi.fn(() => {
        called.resolve();
        return late.promise;
      });
      vi.stubGlobal('fetch', fetchMock);
      const { outbound } = fixture();
      const pending = outbound(makeRequest());
      await called.promise;
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS);
      late.resolve(new Response(new ReadableStream<Uint8Array>({ cancel: canceled })));
      const response = await pending;
      await flushMicrotasks();

      expect(response.status).toBe(504);
      expect(await response.text()).toBe('Egress upstream timeout');
      expect(canceled).toHaveBeenCalledTimes(1);
    }
  );

  it('returns 504 when a rate-limit retry withholds headers until the isolated deadline', async () => {
    const canceled = vi.fn();
    const late = Promise.withResolvers<Response>();
    const firstCalled = Promise.withResolvers<void>();
    const secondCalled = Promise.withResolvers<void>();
    const fetchMock = vi.fn((_request: Request) => {
      if (fetchMock.mock.calls.length === 1) {
        firstCalled.resolve();
        return Promise.resolve(
          new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } })
        );
      }
      secondCalled.resolve();
      return late.promise;
    });
    vi.stubGlobal('fetch', fetchMock);
    const { outbound } = fixture();
    const pending = outbound(githubGetRequest());
    await firstCalled.promise;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(5_000);
    await secondCalled.promise;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS);
    late.resolve(new Response(new ReadableStream<Uint8Array>({ cancel: canceled })));
    const response = await pending;
    await flushMicrotasks();

    expect(response.status).toBe(504);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(canceled).toHaveBeenCalledTimes(1);
  });

  it('rejects with the caller reason when aborted during a rate-limit backoff', async () => {
    const controller = new AbortController();
    const reason = new Error('caller cancelled backoff');
    const firstCalled = Promise.withResolvers<void>();
    const fetchMock = vi.fn((_request: Request) => {
      if (fetchMock.mock.calls.length === 1) {
        firstCalled.resolve();
        return Promise.resolve(
          new Response('rate limited', { status: 429, headers: { 'retry-after': '30' } })
        );
      }
      return Promise.resolve(new Response('ok', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { outbound } = fixture();
    const pending = outbound(githubGetRequest(controller.signal));
    const rejection = expect(pending).rejects.toBe(reason);
    await firstCalled.promise;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops buffering a stalled GitHub upload body when the caller aborts', async () => {
    const controller = new AbortController();
    const reason = new Error('caller cancelled upload buffer');
    const pullStarted = Promise.withResolvers<void>();
    const stalledBody = new ReadableStream<Uint8Array>({
      pull() {
        pullStarted.resolve();
        return new Promise<never>(() => {});
      },
    });
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const { outbound } = fixture();
    const request = new Request(GITHUB_POST_URL, {
      method: 'POST',
      headers: {
        Authorization: basicCredential(CREDENTIAL),
        'Content-Type': 'application/x-git-upload-pack-request',
      },
      body: stalledBody,
      duplex: 'half',
      signal: controller.signal,
    } as RequestInit);
    const pending = outbound(request);
    const rejection = expect(pending).rejects.toBe(reason);
    await Promise.race([pullStarted.promise, vi.advanceTimersByTimeAsync(0)]);

    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS + 1);
    await rejection;
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not redeem or fetch after a timed-out credential resolution completes late', async () => {
    const lateCredential = Promise.withResolvers<{ credential: string }>();
    const resolveStarted = Promise.withResolvers<void>();
    const resolveCredential = vi.fn(() => {
      resolveStarted.resolve();
      return lateCredential.promise;
    });
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const { outbound, redeem } = fixture(resolveCredential);
    const pending = outbound(githubGetRequest());
    await resolveStarted.promise;
    await vi.advanceTimersByTimeAsync(ISOLATED_OUTBOUND_TIMEOUT_MS + 1);

    lateCredential.resolve({ credential: CAPABILITY });
    const response = await pending;
    await flushMicrotasks();
    expect(response.status).toBe(504);
    expect(redeem).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not retry a late rate-limit response that arrives after caller abort', async () => {
    const controller = new AbortController();
    const reason = new Error('caller cancelled request');
    const canceled = vi.fn();
    const late = Promise.withResolvers<Response>();
    const firstCalled = Promise.withResolvers<void>();
    const fetchMock = vi.fn((_request: Request) => {
      if (fetchMock.mock.calls.length === 1) {
        firstCalled.resolve();
        return late.promise;
      }
      return Promise.resolve(new Response('ok', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { outbound } = fixture();
    const pending = outbound(githubGetRequest(controller.signal));
    const rejection = expect(pending).rejects.toBe(reason);
    await firstCalled.promise;
    expect(fetchMock).toHaveBeenCalledTimes(1);

    controller.abort(reason);
    late.resolve(
      new Response(new ReadableStream<Uint8Array>({ cancel: canceled }), {
        status: 429,
        headers: { 'retry-after': '0' },
      })
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(canceled).toHaveBeenCalledTimes(1);
  });

  it('replays an eligible GitHub upload-pack POST byte-for-byte after a 429', async () => {
    const body = new Uint8Array([0x00, 0xff, 0x50, 0x41, 0x43, 0x4b, 0x0a, 0x80, 0x7f]);
    const seen: Uint8Array[] = [];
    const firstCalled = Promise.withResolvers<void>();
    const fetchMock = vi.fn(async (request: Request) => {
      if (seen.length === 0) firstCalled.resolve();
      seen.push(new Uint8Array(await request.arrayBuffer()));
      return seen.length === 1
        ? new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
        : new Response('ok', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { outbound } = fixture();
    const pending = outbound(githubPostRequest(body));
    await firstCalled.promise;
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(2);
    for (const sent of seen) {
      expect(Buffer.from(sent).equals(Buffer.from(body))).toBe(true);
    }
  });
});
