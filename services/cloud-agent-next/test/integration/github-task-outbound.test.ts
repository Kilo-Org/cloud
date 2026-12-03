import { GITHUB_LFS_CONTENT_TYPE } from '@kilocode/worker-utils/github-task-lfs';
import type { GitHubTaskGrant } from '@kilocode/worker-utils/github-task-grant';
import { GITHUB_TASK_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import { afterEach, expect, it, vi } from 'vitest';
import { authorizeGitHubTaskRequest } from '../../../git-token-service/src/github-task-policy.js';
import { forwardResolvedScmCapability } from '../../src/scm-broker/managed-forwarding.js';
import type { GitTokenService } from '../../src/types.js';

const grant: GitHubTaskGrant = {
  revision: 1,
  scopeId: 'task-outbound-fixture',
  taskRef: 'refs/heads/main',
  repository: { id: 42, nodeId: 'R_fixture', owner: 'acme', name: 'repo' },
};

const authorization = 'Bearer scoped-fixture';
const capability = `${GITHUB_TASK_CAPABILITY_PREFIX}fixture`;
const lfsObject = { oid: 'a'.repeat(64), size: 12 };
const lfsBatch = { operation: 'download', objects: [lfsObject] };

afterEach(() => vi.unstubAllGlobals());

it.each([
  {
    name: 'JSON issue creation',
    url: 'https://api.github.com/repos/acme/repo/issues',
    contentType: 'application/json; charset=utf-8',
    body: '{ "title": "Synthetic issue" }',
  },
  {
    name: 'Git LFS batch',
    url: 'https://github.com/acme/repo.git/info/lfs/objects/batch',
    contentType: GITHUB_LFS_CONTENT_TYPE,
    body: JSON.stringify(lfsBatch),
  },
])('forwards the authorized $name body in Workers', async ({ url, contentType, body }) => {
  const request = new Request(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${capability}`, 'content-type': contentType },
    body,
  });
  const tokenService: Pick<GitTokenService, 'redeemGitHubSessionCapability'> = {
    async redeemGitHubSessionCapability(input) {
      const decision = authorizeGitHubTaskRequest(
        {
          url: input.requestUrl,
          method: input.requestMethod,
          contentType: input.requestContentType,
          body: input.requestBody,
        },
        grant
      );
      if (!decision.allowed) return { success: false, reason: 'invalid_upstream_request' };
      return {
        success: true,
        authorization,
        installationId: '42',
        source: 'user',
        appType: 'standard',
      };
    },
  };
  const upstreamRequests: { url: string; authorization: string | null; body: string }[] = [];
  const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const forwarded = new Request(input, init);
    upstreamRequests.push({
      url: forwarded.url,
      authorization: forwarded.headers.get('authorization'),
      body: await forwarded.text(),
    });
    expect(forwarded.method).toBe('POST');
    expect(forwarded.headers.get('content-type')).toBe(contentType);
    if (contentType !== GITHUB_LFS_CONTENT_TYPE) return Response.json({ created: true });
    return Response.json({
      transfer: 'basic',
      objects: [
        {
          ...lfsObject,
          actions: { download: { href: 'https://github-cloud.s3.amazonaws.com/fixture' } },
        },
      ],
    });
  });
  vi.stubGlobal('fetch', upstream);

  const response = await forwardResolvedScmCapability(
    request,
    tokenService,
    { provider: 'github', capability },
    'synthetic-container'
  );
  expect(request.bodyUsed).toBe(true);
  expect(response.status).toBe(200);
  if (contentType !== GITHUB_LFS_CONTENT_TYPE) {
    expect(upstreamRequests).toEqual([{ url, authorization, body: '{"title":"Synthetic issue"}' }]);
    expect(await response.json()).toEqual({ created: true });
  } else {
    expect(upstreamRequests).toEqual([
      { url, authorization, body: JSON.stringify({ ...lfsBatch, transfers: ['basic'] }) },
    ]);
    expect(await response.json()).toEqual({
      transfer: 'basic',
      objects: [
        {
          ...lfsObject,
          authenticated: true,
          actions: {
            download: {
              href: `https://github.com/acme/repo.git/info/lfs/kilo-download/${lfsObject.oid}?size=12`,
              header: { Authorization: `Bearer ${capability}` },
            },
          },
        },
      ],
    });
  }
});
