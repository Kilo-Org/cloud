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
  it('advertises only the scopes of the routes that accept UTS', async () => {
    const served = await metadata({
      GITHUB_USER_TOKEN_BEARER_ACCEPT: 'legacy-and-uts',
      BITBUCKET_WORKSPACE_TOKEN_BEARER_ACCEPT: 'legacy-only',
    });
    expect(served.status).toBe(200);
    expect(served.scopes).toEqual([GITHUB_SCOPE]);
  });

  it('advertises every accepting route, and no disabled one', async () => {
    const served = await metadata({
      GITHUB_USER_TOKEN_BEARER_ACCEPT: 'uts-only',
      BITBUCKET_WORKSPACE_TOKEN_BEARER_ACCEPT: 'legacy-only',
      GITLAB_CREDENTIALS_BEARER_ACCEPT: 'legacy-and-uts',
    });
    expect(served.status).toBe(200);
    expect(served.scopes.sort()).toEqual([GITHUB_SCOPE, GITLAB_SCOPE].sort());
  });

  it('answers 404 while no route accepts UTS', async () => {
    for (const mode of [undefined, 'legacy-only']) {
      const served = await metadata({ USER_BEARER_ACCEPT: mode });
      expect(served.status).toBe(404);
      expect(served.cacheControl).toBe('no-store');
      expect(served.scopes).toEqual([]);
    }
  });
});

describe('production receiver pin', () => {
  const GITLAB_PATH = '/internal/gitlab/credentials' as const;

  it.each([undefined, '', 'legacy-only', 'legacy-and-sts'])(
    'refuses the legacy arm under WORKER_ENV=production with mode %j',
    async mode => {
      const request = new Request(`https://git-token-service.test${GITLAB_PATH}`, {
        method: 'POST',
      });
      const admission = await admitGitAssertion(
        request,
        {
          WORKER_ENV: 'production',
          STS_ENVIRONMENT: 'production',
          STS_RESOURCE_ORIGIN: 'https://git-token-service.kilosessions.ai',
          INTERNAL_CREDENTIAL_ACCEPT: mode,
        },
        GITLAB_PATH
      );
      expect(admission.kind).toBe('refused');
    }
  );

  it('keeps the legacy arm outside production', async () => {
    const request = new Request(`https://git-token-service.test${GITLAB_PATH}`, {
      method: 'POST',
    });
    const admission = await admitGitAssertion(
      request,
      { WORKER_ENV: 'development', INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only' },
      GITLAB_PATH
    );
    expect(admission.kind).toBe('legacy');
  });
});

describe('the STS-protected resource metadata under the production pin', () => {
  const METADATA_ENV = {
    WORKER_ENV: 'production',
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: 'https://git-token-service.kilosessions.ai',
  } as const;

  it.each([undefined, '', 'legacy-only', 'legacy-and-sts'])(
    'serves the document under WORKER_ENV=production with mode %j',
    mode => {
      const env: GitAssertionEnv = { ...METADATA_ENV, INTERNAL_CREDENTIAL_ACCEPT: mode };
      expect(gitServiceResourceMetadata(env)?.status).toBe(200);
    }
  );

  it('names its own metadata path', () => {
    expect(gitServiceReceiver.metadataPath).toBe('/.well-known/oauth-protected-resource/internal');
  });

  it('stays absent outside production while the switch does not admit STS', () => {
    expect(
      gitServiceResourceMetadata({
        WORKER_ENV: 'development',
        STS_ENVIRONMENT: 'staging',
        STS_RESOURCE_ORIGIN: 'http://127.0.0.1:8787',
        INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only',
      })
    ).toBeNull();
  });
});
