import { beforeEach, describe, expect, it, vi } from 'vitest';

const createWorkerGitHubEgressFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/github-egress-client/worker', () => ({
  createWorkerGitHubEgressFetch: createWorkerGitHubEgressFetchMock,
}));

import { gitHubEgressFetchForOrganization } from './github-egress';

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const OTHER_ORGANIZATION = '22222222-2222-4222-8222-22222222222b';
const STS = { mintTokens: vi.fn() } as unknown as CloudflareEnv['STS'];

beforeEach(() => {
  createWorkerGitHubEgressFetchMock.mockReset();
});

describe('gitHubEgressFetchForOrganization', () => {
  it('keeps a missing organization direct', () => {
    expect(
      gitHubEgressFetchForOrganization({ GITHUB_EGRESS_ORG_IDS: ORGANIZATION, STS }, null)
    ).toBeNull();
    expect(createWorkerGitHubEgressFetchMock).not.toHaveBeenCalled();
  });

  it('keeps an unlisted organization direct', () => {
    expect(
      gitHubEgressFetchForOrganization(
        {
          GITHUB_EGRESS_ORG_IDS: ORGANIZATION,
          GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
          STS,
        },
        OTHER_ORGANIZATION
      )
    ).toBeNull();
    expect(createWorkerGitHubEgressFetchMock).not.toHaveBeenCalled();
  });

  it('builds the egress client for an enrolled organization with the auto-analysis caller', () => {
    const githubFetch = vi.fn();
    createWorkerGitHubEgressFetchMock.mockReturnValue(githubFetch);

    expect(
      gitHubEgressFetchForOrganization(
        {
          GITHUB_EGRESS_ORG_IDS: ORGANIZATION,
          GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
          STS,
        },
        ORGANIZATION
      )
    ).toBe(githubFetch);
    expect(createWorkerGitHubEgressFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ GITHUB_EGRESS_ORIGIN: 'https://egress.example.com', STS }),
      'security-auto-analysis',
      ORGANIZATION
    );
  });

  it('passes the configured proof to the egress client', () => {
    const key = 'security-auto-analysis-test-broker-key-0123456789';
    gitHubEgressFetchForOrganization(
      {
        ENVIRONMENT: 'development',
        GITHUB_EGRESS_ORG_IDS: ORGANIZATION,
        GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
        STS,
        STS_BROKER_CALLER_HMAC_KEY: key,
      },
      ORGANIZATION
    );

    expect(createWorkerGitHubEgressFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ STS }),
      'security-auto-analysis',
      ORGANIZATION,
      { brokerProof: { key, caller: 'security-auto-analysis', environment: 'development' } }
    );
  });

  it('fails closed for an enrolled organization with no usable configuration', () => {
    createWorkerGitHubEgressFetchMock.mockImplementation(() => {
      throw new TypeError('egressOrigin must be an https origin');
    });

    expect(() =>
      gitHubEgressFetchForOrganization({ GITHUB_EGRESS_ORG_IDS: ORGANIZATION, STS }, ORGANIZATION)
    ).toThrow(TypeError);
  });
});
