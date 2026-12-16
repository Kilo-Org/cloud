import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearGitHubEgressRouteCacheForTest,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';

const createWorkerGitHubEgressFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/github-egress-client/worker', () => ({
  createWorkerGitHubEgressFetch: createWorkerGitHubEgressFetchMock,
}));

import { GitHubEgressRouteError, gitHubEgressFetchForOrganization } from './github-egress';

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const OTHER_ORGANIZATION = '22222222-2222-4222-8222-22222222222b';
const STS = { mintTokens: vi.fn() } as unknown as CloudflareEnv['STS'];

const key = 'synthetic-security-auto-analysis-test-broker-key';
const callerProof = {
  brokerProof: { key, caller: 'security-auto-analysis', environment: 'production' },
};

function dbWithSetting(enabled: boolean, onSelect = vi.fn()): GitHubEgressRouteDb {
  return {
    select: () => {
      onSelect();
      return {
        from: () => ({
          where: () => ({ limit: async () => [{ enabled }] }),
        }),
      };
    },
  } as unknown as GitHubEgressRouteDb;
}

beforeEach(() => {
  clearGitHubEgressRouteCacheForTest();
  createWorkerGitHubEgressFetchMock.mockReset();
});

describe('gitHubEgressFetchForOrganization', () => {
  it('keeps a missing organization direct without reading the database', async () => {
    const onSelect = vi.fn();
    await expect(
      gitHubEgressFetchForOrganization(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS },
        dbWithSetting(true, onSelect),
        null
      )
    ).resolves.toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
    expect(createWorkerGitHubEgressFetchMock).not.toHaveBeenCalled();
  });

  it('keeps a disabled organization direct', async () => {
    await expect(
      gitHubEgressFetchForOrganization(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
          STS,
        },
        dbWithSetting(false),
        OTHER_ORGANIZATION
      )
    ).resolves.toBeNull();
    expect(createWorkerGitHubEgressFetchMock).not.toHaveBeenCalled();
  });

  it('uses the legacy allowlist while the organization setting is off', async () => {
    const githubFetch = vi.fn();
    createWorkerGitHubEgressFetchMock.mockReturnValue(githubFetch);

    await expect(
      gitHubEgressFetchForOrganization(
        {
          GITHUB_EGRESS_ORG_IDS: ` ${ORGANIZATION} `,
          GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
          STS,
          STS_BROKER_CALLER_HMAC_KEY: key,
        },
        dbWithSetting(false),
        ORGANIZATION
      )
    ).resolves.toBe(githubFetch);
    expect(createWorkerGitHubEgressFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_EGRESS_ORG_IDS: ` ${ORGANIZATION} `,
        GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
        STS,
      }),
      'security-auto-analysis',
      ORGANIZATION,
      callerProof
    );
  });

  it('builds the egress client for an enabled organization with the auto-analysis caller', async () => {
    const githubFetch = vi.fn();
    createWorkerGitHubEgressFetchMock.mockReturnValue(githubFetch);

    await expect(
      gitHubEgressFetchForOrganization(
        {
          GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
          STS,
          STS_BROKER_CALLER_HMAC_KEY: key,
        },
        dbWithSetting(true),
        ORGANIZATION
      )
    ).resolves.toBe(githubFetch);
    expect(createWorkerGitHubEgressFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
        STS,
      }),
      'security-auto-analysis',
      ORGANIZATION,
      callerProof
    );
  });

  it('passes the configured proof to the egress client', async () => {
    await gitHubEgressFetchForOrganization(
      {
        ENVIRONMENT: 'development',
        GITHUB_EGRESS_ORG_IDS: ORGANIZATION,
        GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
        STS,
        STS_BROKER_CALLER_HMAC_KEY: key,
      },
      dbWithSetting(true),
      ORGANIZATION
    );

    expect(createWorkerGitHubEgressFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS,
      }),
      'security-auto-analysis',
      ORGANIZATION,
      { brokerProof: { key, caller: 'security-auto-analysis', environment: 'development' } }
    );
  });

  it('wraps a route lookup failure without exposing the query', async () => {
    const failure = new Error(
      'select organizations.settings from organizations where id = 11111111-1111-4111-8111-11111111111a'
    );
    const db = {
      select: () => {
        throw failure;
      },
    } as unknown as GitHubEgressRouteDb;

    const error = await gitHubEgressFetchForOrganization(
      { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS },
      db,
      ORGANIZATION
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubEgressRouteError);
    const routeError = error as GitHubEgressRouteError;
    expect(routeError).toMatchObject({
      name: 'GitHubEgressRouteError',
      message: 'GitHub egress route lookup failed',
      cause: failure,
    });
    expect(routeError.message).not.toContain(ORGANIZATION);
    expect(createWorkerGitHubEgressFetchMock).not.toHaveBeenCalled();
  });

  it('fails closed for an enabled organization with no usable configuration', async () => {
    createWorkerGitHubEgressFetchMock.mockImplementation(() => {
      throw new TypeError('egressOrigin must be an https origin');
    });

    await expect(
      gitHubEgressFetchForOrganization(
        { STS, STS_BROKER_CALLER_HMAC_KEY: key },
        dbWithSetting(true),
        ORGANIZATION
      )
    ).rejects.toThrow(TypeError);
  });
});
