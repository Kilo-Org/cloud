/**
 * @jest-environment node
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const mockFetchWithinBudget = jest.fn();

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) =>
    name === 'CLOUD_AGENT_NEXT_API_URL' ? 'https://cloud-agent.test' : (process.env[name] ?? ''),
}));
jest.mock('@/lib/bounded-service-fetch', () => ({
  fetchWithinBudget: (...args: unknown[]) => mockFetchWithinBudget(...args),
}));

import { readCodeReviewComputeBilling } from './compute-billing';

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-internal-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('Code Review compute billing placement', () => {
  it('queries the actual placement with a saved allocation', async () => {
    mockFetchWithinBudget.mockResolvedValueOnce(
      Response.json({
        enabled: false,
        policy: 'exempt',
        admitted: true,
        placement: 'byoc',
      })
    );
    await expect(
      readCodeReviewComputeBilling({ type: 'org', id: 'org-1' }, 'aws-ec2-8g')
    ).resolves.toEqual({
      enabled: false,
      policy: 'exempt',
      admitted: true,
      placement: 'byoc',
    });
    expect(mockFetchWithinBudget).toHaveBeenLastCalledWith(
      'https://cloud-agent.test/internal/code-review/billing/org/org-1?allocation=aws-ec2-8g',
      { headers: { 'x-internal-api-key': 'test-internal-secret' }, cache: 'no-store' }
    );
  });

  it('reads billing status for a dedicated review container', async () => {
    mockFetchWithinBudget.mockResolvedValueOnce(
      Response.json({
        enabled: true,
        policy: 'charged',
        admitted: true,
        placement: 'dedicated',
      })
    );
    await expect(readCodeReviewComputeBilling({ type: 'user', id: 'oauth/user' })).resolves.toEqual(
      {
        enabled: true,
        policy: 'charged',
        admitted: true,
        placement: 'dedicated',
      }
    );
    expect(mockFetchWithinBudget).toHaveBeenLastCalledWith(
      'https://cloud-agent.test/internal/code-review/billing/user/oauth%2Fuser',
      { headers: { 'x-internal-api-key': 'test-internal-secret' }, cache: 'no-store' }
    );
  });

  it('rejects an unknown placement', async () => {
    mockFetchWithinBudget.mockResolvedValueOnce(
      Response.json({
        enabled: false,
        policy: 'shadow',
        admitted: false,
        placement: 'somewhere-else',
      })
    );
    await expect(readCodeReviewComputeBilling({ type: 'org', id: 'org-1' })).rejects.toThrow();
  });
});
