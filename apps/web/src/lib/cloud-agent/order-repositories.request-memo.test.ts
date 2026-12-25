import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import type * as OrderRepositoriesModule from './order-repositories';

type UsageRow = {
  gitUrl: string | null;
  count: number;
  latestUsedAt: string | null;
};

const mockSelect = jest.fn();
const mockFrom = jest.fn();
const mockWhere = jest.fn();
const mockGroupBy = jest.fn<(rows: UsageRow[]) => Promise<UsageRow[]>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: (fullName: string, instanceUrl: string) => `${instanceUrl}/${fullName}.git`,
}));

const requireFromHere = createRequire(__filename);
const { fetchRepositoryUsageByKey } = requireFromHere(
  './order-repositories'
) as typeof OrderRepositoriesModule;

beforeEach(() => {
  jest.clearAllMocks();
  mockGroupBy.mockResolvedValue([]);
  mockSelect.mockReturnValue({ from: mockFrom });
  mockFrom.mockReturnValue({ where: mockWhere });
  mockWhere.mockReturnValue({ groupBy: mockGroupBy });
});

describe('fetchRepositoryUsageByKey request memo', () => {
  test('shares one usage aggregation per Headers, user, and canonical organization', async () => {
    mockGroupBy.mockResolvedValue([
      { gitUrl: 'https://github.com/acme/repo', count: 2, latestUsedAt: '2026-01-01T00:00:00Z' },
    ]);
    const headers = new Headers({ 'x-request-id': '00000000-0000-4000-8000-000000000001' });

    const first = await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: 'ORG-1',
      headersList: headers,
    });
    const second = await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: 'org-1',
      headersList: headers,
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(first?.get('https://github.com/acme/repo')).toEqual({
      count: 2,
      latestUsedAt: '2026-01-01T00:00:00Z',
    });
  });

  test('shares an in-flight aggregation across concurrent calls in the same request', async () => {
    let resolveRows!: (rows: UsageRow[]) => void;
    mockGroupBy.mockReturnValue(
      new Promise(resolve => {
        resolveRows = resolve;
      })
    );
    const headers = new Headers();

    const first = fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: null,
      headersList: headers,
    });
    const second = fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: null,
      headersList: headers,
    });
    expect(mockSelect).toHaveBeenCalledTimes(1);

    resolveRows([]);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(secondResult);
  });

  test('does not share across different Headers instances', async () => {
    await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: null,
      headersList: new Headers(),
    });
    await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: null,
      headersList: new Headers(),
    });
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  test('does not share across users or organization scopes', async () => {
    const headers = new Headers();
    await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: null,
      headersList: headers,
    });
    await fetchRepositoryUsageByKey({
      userId: 'user-2',
      organizationId: null,
      headersList: headers,
    });
    await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: 'org-1',
      headersList: headers,
    });
    await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: 'org-2',
      headersList: headers,
    });
    expect(mockSelect).toHaveBeenCalledTimes(4);
  });

  test('does not cache calls without request headers', async () => {
    await fetchRepositoryUsageByKey({ userId: 'user-1', organizationId: null });
    await fetchRepositoryUsageByKey({ userId: 'user-1', organizationId: null });
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  test('evicts failed reads so later calls retry within the same request', async () => {
    const headers = new Headers();
    mockGroupBy.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(
      fetchRepositoryUsageByKey({
        userId: 'user-1',
        organizationId: null,
        headersList: headers,
      })
    ).resolves.toBeNull();

    mockGroupBy.mockResolvedValue([
      { gitUrl: 'https://github.com/acme/repo', count: 1, latestUsedAt: '2026-01-01T00:00:00Z' },
    ]);
    const retried = await fetchRepositoryUsageByKey({
      userId: 'user-1',
      organizationId: null,
      headersList: headers,
    });

    expect(mockSelect).toHaveBeenCalledTimes(2);
    expect(retried?.get('https://github.com/acme/repo')?.count).toBe(1);
  });
});
