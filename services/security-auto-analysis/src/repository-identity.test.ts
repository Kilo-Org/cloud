import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const egressForOrganizationMock = vi.hoisted(() => vi.fn());
vi.mock('./github-egress', () => ({
  gitHubEgressFetchForOrganization: egressForOrganizationMock,
}));

import { resolveFindingRepository } from './repository-identity';

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const REPOSITORY_ID = '4242';
const DB = {} as never;

function env(): CloudflareEnv {
  return {
    GIT_TOKEN_SERVICE: {
      getTokenForRepositoryId: vi.fn(async () => ({
        success: true,
        token: 'installation-token',
      })),
    },
  } as unknown as CloudflareEnv;
}

function repositoryResponse(): Response {
  return Response.json({ id: Number(REPOSITORY_ID), full_name: 'o/r' });
}

let globalFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  egressForOrganizationMock.mockReset();
  globalFetch = vi.fn(async () => repositoryResponse());
  vi.stubGlobal('fetch', globalFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveFindingRepository egress routing', () => {
  it('keeps a user-owned finding on the direct path', async () => {
    egressForOrganizationMock.mockReturnValue(null);

    await expect(
      resolveFindingRepository({
        env: env(),
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({
      status: 'ok',
      fullName: 'o/r',
      token: 'installation-token',
      githubFetch: null,
    });

    expect(egressForOrganizationMock).toHaveBeenCalledWith(expect.anything(), DB, undefined);
    expect(globalFetch).toHaveBeenCalledWith(
      `https://api.github.com/repositories/${REPOSITORY_ID}`,
      expect.anything()
    );
  });

  it('sends an enrolled organization through the egress fetch', async () => {
    const egressFetch = vi.fn(async () => repositoryResponse());
    egressForOrganizationMock.mockReturnValue(egressFetch);

    await expect(
      resolveFindingRepository({
        env: env(),
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        orgId: ORGANIZATION,
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({
      status: 'ok',
      fullName: 'o/r',
      token: 'installation-token',
      githubFetch: egressFetch,
    });

    expect(egressForOrganizationMock).toHaveBeenCalledWith(expect.anything(), DB, ORGANIZATION);
    expect(egressFetch).toHaveBeenCalledWith(
      `https://api.github.com/repositories/${REPOSITORY_ID}`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer installation-token' }),
      })
    );
    expect(globalFetch).not.toHaveBeenCalled();
  });
});
