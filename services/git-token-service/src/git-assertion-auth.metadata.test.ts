import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { gitBrowserResourceMetadata, type GitAssertionEnv } from './git-assertion-auth';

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
