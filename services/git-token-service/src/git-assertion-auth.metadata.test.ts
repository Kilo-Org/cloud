import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  admitGitAssertion,
  gitBrowserResourceMetadata,
  gitServiceResourceMetadata,
  gitServiceReceiver,
  type GitAssertionEnv,
} from './git-assertion-auth';

const GITHUB_SCOPE = 'git-token-service:github-user-authorizations.read';
const GITLAB_SCOPE = 'git-token-service:gitlab.credentials.read';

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
      'git-token-service:github-user-authorizations.disconnect',
      GITHUB_SCOPE,
      'git-token-service:bitbucket.workspace-access-token',
      GITLAB_SCOPE,
      'git-token-service:bitbucket.code-review.pull-request',
      'git-token-service:bitbucket.code-review.webhooks.ensure',
      'git-token-service:bitbucket.code-review.webhooks.delete',
      'git-token-service:bitbucket.repositories.read',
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
  it('serves the document for its configured resource', () => {
    expect(
      gitServiceResourceMetadata({
        WORKER_ENV: 'production',
        STS_ENVIRONMENT: 'production',
        STS_RESOURCE_ORIGIN: 'https://git-token-service.kilosessions.ai',
      })?.status
    ).toBe(200);
  });

  it('names its own metadata path', () => {
    expect(gitServiceReceiver.metadataPath).toBe('/.well-known/oauth-protected-resource/internal');
  });
});
