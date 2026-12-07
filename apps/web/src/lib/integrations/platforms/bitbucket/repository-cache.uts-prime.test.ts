/* eslint-disable drizzle/enforce-delete-with-where */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Organization, User } from '@kilocode/db/schema';
import { platform_integrations, platform_oauth_credentials } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import type * as ServerConfig from '@kilocode/web-shared/lib/config.server';
import type { ForgeAccountToken, ForgeBrowserSession } from './forge-token-mint';

const mockMint =
  jest.fn<(session: ForgeBrowserSession, organizationId: string) => Promise<ForgeAccountToken>>();
// The current sender: the STS caller token, with the browser UTS proof when one rides along.
const mockSenderAuth = jest.fn(
  async (
    _path: string,
    _kiloUserId: string,
    _organizationId?: string,
    _body?: string,
    utsBearer?: string
  ): Promise<{ headers: Record<string, string>; redirect?: 'error' }> => ({
    headers: {
      'x-kilo-service-authorization': 'sts-caller-fixture',
      'x-kilo-git-user-assertion': utsBearer ?? 'signed-user-fixture',
    },
    redirect: 'error',
  })
);

// The cache loads its client (and that client loads the mint) on import, so mock and import it
// per test: `jest.doMock` applies to the fresh registry `jest.resetModules()` installs.
function prepareMocks(): void {
  jest.resetModules();
  jest.doMock('@kilocode/web-shared/lib/config.server', () => {
    const actual = jest.requireActual<typeof ServerConfig>(
      '@kilocode/web-shared/lib/config.server'
    );
    return { ...actual, GIT_TOKEN_SERVICE_API_URL: 'https://git-token-service.example.test' };
  });
  jest.doMock('./forge-token-mint', () => ({
    mintForgeAccountToken: mockMint,
    forgeTokenServiceOrigin: () => 'https://git-token-service.example.test',
  }));
  jest.doMock('../git-token-service-auth', () => ({ gitTokenServiceAuth: mockSenderAuth }));
}

const WORKSPACE = {
  uuid: '123e4567-e89b-12d3-a456-426614174020',
  slug: 'acme',
  name: 'Acme',
};
const CACHED_REPOSITORY = {
  id: '123e4567-e89b-12d3-a456-426614174021',
  name: 'widgets',
  full_name: 'acme/widgets',
  private: true,
  default_branch: 'main',
};
const LIVE_REPOSITORY = {
  id: CACHED_REPOSITORY.id,
  workspaceUuid: WORKSPACE.uuid,
  name: CACHED_REPOSITORY.name,
  fullName: CACHED_REPOSITORY.full_name,
  private: CACHED_REPOSITORY.private,
  defaultBranch: CACHED_REPOSITORY.default_branch,
};

function session(userId: string): ForgeBrowserSession {
  return {
    userId,
    headersList: new Headers({ cookie: 'kilo-web-authority-abc=secret' }),
    scopedUtsBrowserSession: true,
    webSessionId: '123e4567-e89b-12d3-a456-426614174031',
    webSessionPepper: 'pepper',
  };
}

async function insertOrganizationIntegration(userId: string, organizationId: string) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: null,
      owned_by_organization_id: organizationId,
      created_by_user_id: userId,
      platform: 'bitbucket',
      integration_type: 'oauth',
      platform_installation_id: WORKSPACE.uuid,
      platform_account_id: WORKSPACE.uuid,
      platform_account_login: WORKSPACE.slug,
      scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      repository_access: 'all',
      repositories: null,
      repositories_synced_at: null,
      integration_status: 'active',
      metadata: { state: 'active', workspace: WORKSPACE },
    })
    .returning();
  if (!integration) throw new Error('Expected Bitbucket integration');
  await db.insert(platform_oauth_credentials).values({
    platform_integration_id: integration.id,
    authorized_by_user_id: userId,
    provider_subject_id: '123e4567-e89b-12d3-a456-426614174010',
    provider_subject_login: 'bucket-user',
    access_token_encrypted: 'access-envelope',
    access_token_expires_at: '2030-01-01T00:00:00.000Z',
    refresh_token_encrypted: 'refresh-envelope',
  });
  return integration;
}

function listingResponse(): Response {
  return new Response(JSON.stringify({ status: 'available', repositories: [LIVE_REPOSITORY] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Bitbucket repository cache UTS prime through the real client', () => {
  let user: User;
  let organization: Organization;

  beforeAll(async () => {
    user = await insertTestUser();
    organization = await createTestOrganization('Bitbucket Prime Org', user.id, 0);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockMint.mockReset();
    mockSenderAuth.mockClear();
    prepareMocks();
  });

  afterEach(async () => {
    await db.delete(platform_oauth_credentials);
    await db.delete(platform_integrations);
    jest.restoreAllMocks();
    delete process.env.GIT_FORGE_TOKEN_ISSUER;
  });

  it('mints the organization scope and writes the prime through the real client', async () => {
    process.env.GIT_FORGE_TOKEN_ISSUER = 'uts';
    const { primeBitbucketRepositoryCache } = await import('./repository-cache');
    const integration = await insertOrganizationIntegration(user.id, organization.id);
    mockMint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(listingResponse());

    await primeBitbucketRepositoryCache({
      owner: { type: 'org', id: organization.id },
      kiloUserId: user.id,
      integrationId: integration.id,
      mint: session(user.id),
    });

    expect(mockMint).toHaveBeenCalledWith(
      expect.objectContaining({ deferred: true }),
      organization.id
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      'https://git-token-service.example.test/internal/bitbucket/repositories'
    );
    expect(init?.headers).toEqual(
      expect.objectContaining({ 'x-kilo-git-user-assertion': 'uts-token' })
    );
    expect(mockSenderAuth).toHaveBeenCalledWith(
      '/internal/bitbucket/repositories',
      user.id,
      organization.id,
      undefined,
      'uts-token'
    );

    const [updated] = await db
      .select({ repositories: platform_integrations.repositories })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updated?.repositories).toEqual([CACHED_REPOSITORY]);
  });

  it('skips a revoked session without a receiver call or legacy signing', async () => {
    process.env.GIT_FORGE_TOKEN_ISSUER = 'uts';
    const { primeBitbucketRepositoryCache } = await import('./repository-cache');
    const integration = await insertOrganizationIntegration(user.id, organization.id);
    mockMint.mockResolvedValue({ kind: 'refused' });
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await primeBitbucketRepositoryCache({
      owner: { type: 'org', id: organization.id },
      kiloUserId: user.id,
      integrationId: integration.id,
      mint: session(user.id),
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockSenderAuth).not.toHaveBeenCalled();
    const [unchanged] = await db
      .select({ repositories: platform_integrations.repositories })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(unchanged?.repositories).toBeNull();
  });
});
