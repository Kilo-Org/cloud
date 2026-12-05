import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitHubAppCredentialLifecycle,
  type AuthorizationRow,
} from './github-app-credential-lifecycle.js';
import { testSts } from './sts-test-fixture';

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const EGRESS_ORIGIN = 'https://egress.example.com';

/**
 * The user-token routes carry the long-lived App client secret, so they stay direct even when an
 * organization is enrolled in the shared GitHub egress.
 */
class TestLifecycle extends GitHubAppCredentialLifecycle {
  refresh(clientId: string, clientSecret: string, refreshToken: string) {
    return this.requestAuthorizationRefresh({
      authorization: {} as AuthorizationRow,
      clientId,
      clientSecret,
      refreshToken,
    });
  }

  revoke(accessToken: string) {
    return this.revokeAuthorizationOnGitHub(accessToken);
  }
}

function lifecycle(): TestLifecycle {
  return new TestLifecycle({
    GITHUB_APP_CLIENT_ID: 'synthetic-client',
    STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'synthetic-secret' }),
    GITHUB_EGRESS_ORG_IDS: ORGANIZATION,
    GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN,
  } as unknown as CloudflareEnv);
}

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('GitHub App credential lifecycle', () => {
  it('refreshes a user OAuth grant at github.com, never through the egress', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        access_token: 'synthetic-access',
        expires_in: 3600,
        refresh_token: 'synthetic-refresh',
        refresh_token_expires_in: 7200,
      })
    );

    await expect(
      lifecycle().refresh('synthetic-client', 'synthetic-secret', 'synthetic-refresh')
    ).resolves.toMatchObject({ status: 'available' });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://github.com/login/oauth/access_token');
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(EGRESS_ORIGIN);
  });

  it('revokes a user grant at api.github.com, never through the egress', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(lifecycle().revoke('synthetic-access')).resolves.toBe('revoked');

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(EGRESS_ORIGIN);
  });
});
