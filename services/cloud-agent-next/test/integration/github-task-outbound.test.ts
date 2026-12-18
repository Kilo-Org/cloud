import 'cloudflare:test';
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
    body: JSON.stringify({ operation: 'download', objects: [{ oid: 'a'.repeat(64), size: 12 }] }),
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
  const upstream = vi.fn(async (forwarded: Request) =>
    Response.json({
      url: forwarded.url,
      method: forwarded.method,
      authorization: forwarded.headers.get('authorization'),
      contentType: forwarded.headers.get('content-type'),
      body: await forwarded.text(),
    })
  );
  vi.stubGlobal('fetch', upstream);

  const response = await forwardResolvedScmCapability(
    request,
    tokenService,
    { provider: 'github', capability },
    'synthetic-container'
  );
  expect(request.bodyUsed).toBe(true);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ url, method: 'POST', authorization, contentType, body });
});
