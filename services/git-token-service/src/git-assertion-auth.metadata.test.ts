import { STS_GIT_TOKEN_SERVICE_ROUTES } from '@kilocode/sts-contracts';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  BITBUCKET_REPOSITORIES_READ_SCOPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  GITHUB_USER_DISCONNECT_SCOPE,
  GITHUB_USER_TOKEN_SCOPE,
  GITLAB_CREDENTIALS_READ_SCOPE,
} from '@kilocode/uts-contracts';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  admitGitAssertion,
  gitBrowserResourceMetadata,
  gitServiceResourceMetadata,
  gitServiceReceiver,
  type GitAssertionEnv,
} from './git-assertion-auth';

let uts: UtsFixture;

beforeAll(async () => {
  uts = await createUtsFixture('development');
});

function env(overrides: Partial<GitAssertionEnv> = {}): GitAssertionEnv {
  return { WORKER_ENV: 'development', UTS_FEED: uts.feed, ...overrides };
}

async function metadata(overrides: Partial<GitAssertionEnv> = {}) {
  const response = gitBrowserResourceMetadata(env(overrides));
  const body = (await response.json()) as { scopes_supported?: string[]; error?: string };
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    scopes: body.scopes_supported ?? [],
  };
}

describe('gitBrowserResourceMetadata', () => {
  it('advertises every UTS assertion route scope', async () => {
    const served = await metadata();
    expect(served.status).toBe(200);
    expect(served.scopes).toEqual([
      GITHUB_USER_DISCONNECT_SCOPE,
      GITHUB_USER_TOKEN_SCOPE,
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
      GITLAB_CREDENTIALS_READ_SCOPE,
      BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
      BITBUCKET_CODE_REVIEW_SCOPES.webhookEnsure,
      BITBUCKET_CODE_REVIEW_SCOPES.webhookDelete,
      BITBUCKET_REPOSITORIES_READ_SCOPE,
    ]);
  });

  it('answers 404 while the deployment has no UTS configuration', async () => {
    const served = await metadata({ UTS_FEED: undefined });
    expect(served.status).toBe(404);
    expect(served.cacheControl).toBe('no-store');
    expect(served.scopes).toEqual([]);
  });
});

describe('Git token service admission', () => {
  const GITLAB_PATH = '/internal/gitlab/credentials' as const;

  it.each(['production', 'staging', undefined])(
    'requires an STS service token with WORKER_ENV=%j',
    async workerEnv => {
      const request = new Request(`https://git-token-service.test${GITLAB_PATH}`, {
        method: 'POST',
      });
      const admission = await admitGitAssertion(
        request,
        {
          WORKER_ENV: workerEnv,
          STS_ENVIRONMENT: 'production',
          STS_RESOURCE_ORIGIN: 'https://git-token-service.kilosessions.ai',
        },
        GITLAB_PATH
      );
      expect(admission.kind).toBe('refused');
    }
  );

  it('keeps the legacy arm in development', async () => {
    const request = new Request(`https://git-token-service.test${GITLAB_PATH}`, {
      method: 'POST',
    });
    const admission = await admitGitAssertion(request, { WORKER_ENV: 'development' }, GITLAB_PATH);
    expect(admission.kind).toBe('legacy');
  });
});

describe('STS-protected resource metadata', () => {
  it('serves the document for its configured resource in route declaration order', async () => {
    const response = gitServiceResourceMetadata({
      WORKER_ENV: 'production',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://git-token-service.kilosessions.ai',
    });
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { scopes_supported?: string[] };
    expect(body.scopes_supported).toEqual([
      ...new Set(Object.values(STS_GIT_TOKEN_SERVICE_ROUTES).map(route => route.scope)),
    ]);
  });

  it('names its own metadata path', () => {
    expect(gitServiceReceiver.metadataPath).toBe('/.well-known/oauth-protected-resource/internal');
  });
});
