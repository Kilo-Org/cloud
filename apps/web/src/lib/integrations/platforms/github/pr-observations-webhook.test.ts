const mockIntegrations = jest.fn();
const mockIntegrationSelect = jest.fn();
const mockPrecheckRows = jest.fn();
const mockPrecheck = jest.fn();
const mockRows = jest.fn();
const mockRowSelect = jest.fn();
const mockOrderBy = jest.fn();
const mockLock = jest.fn();
const mockUpdate = jest.fn();
const mockFilterAuthorized = jest.fn();
const mockTransaction = jest.fn();
const mockTx = {
  select: (selection: unknown) => {
    mockRowSelect(selection);
    return {
      from: () => ({
        where: (condition: unknown) => {
          mockRows(condition);
          return {
            orderBy: (...order: unknown[]) => {
              mockOrderBy(...order);
              return { for: mockLock };
            },
          };
        },
      }),
    };
  },
  update: () => ({
    set: (value: unknown) => ({
      from: (fromClause: unknown) => ({
        where: (condition: unknown) => mockUpdate(value, condition, fromClause),
      }),
    }),
  }),
};
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const schema = jest.requireActual<typeof DbSchema>('@kilocode/db/schema');
  return {
    db: {
      select: (selection: unknown) => ({
        from: (table: unknown) => ({
          where: (condition: unknown) => {
            if (table === schema.github_branch_pull_requests) {
              return {
                limit: (limit: unknown) => {
                  mockPrecheck(condition, limit);
                  return mockPrecheckRows();
                },
              };
            }
            mockIntegrationSelect(selection);
            return mockIntegrations(condition);
          },
        }),
      }),
      transaction: (callback: (tx: typeof mockTx) => Promise<void>) => mockTransaction(callback),
    },
  };
});
jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  filterAuthorizedGitHubInstallationIntegrationIds: (...args: unknown[]) =>
    mockFilterAuthorized(...args),
}));

import type * as DbSchema from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { observePrWebhook } from './pr-observations-webhook';
import {
  createEmptyPrObservations,
  getPrObservationSummary,
  normalizePrObservationEvent,
  reducePrObservation,
} from './pr-observations';

type UpdatedRow = {
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  pr_number: number;
  pr_observations: unknown;
};

function extractUpdates(fromClause: unknown): UpdatedRow[] {
  const query = new PgDialect().sqlToQuery(fromClause as SQL);
  const payload = query.params.find(value => typeof value === 'string' && value.startsWith('['));
  if (typeof payload !== 'string') throw new Error('expected update payload');
  return JSON.parse(payload) as UpdatedRow[];
}

const head = 'a'.repeat(40);
const payload = {
  installation: { id: 10 },
  repository: { id: 20, full_name: 'owner/repo' },
  id: 100,
  sha: head,
  context: 'test',
  state: 'failure',
  updated_at: '2026-10-21T12:00:00Z',
};
const integration = {
  id: 'integration-1',
  owned_by_user_id: 'oauth/user',
  owned_by_organization_id: null,
  repository_access: 'selected',
  repositories: [{ id: 20, full_name: 'owner/repo' }],
};
const cache = {
  owned_by_organization_id: null,
  owned_by_user_id: 'oauth/user',
  git_url: 'https://github.com/owner/repo',
  pr_number: 7,
  pr_head_sha: head,
  pr_observations: null,
};
const input = { eventType: 'status', payload, appType: 'standard' as const };
describe('passive PR webhook observer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrecheckRows.mockResolvedValue([{ git_url: 'https://github.com/owner/repo' }]);
    mockIntegrations.mockResolvedValue([integration]);
    mockFilterAuthorized.mockImplementation((_installationId, _appType, ids: string[]) =>
      Promise.resolve(ids)
    );
    mockLock.mockResolvedValue([cache]);
    mockUpdate.mockResolvedValue(undefined);
    mockTransaction.mockImplementation(callback => callback(mockTx));
  });
  it('batches authorization and locks tenant/repository-scoped rows', async () => {
    await observePrWebhook(input);
    expect(Object.keys(mockIntegrationSelect.mock.calls[0][0])).toEqual([
      'id',
      'owned_by_organization_id',
      'owned_by_user_id',
    ]);
    expect(mockFilterAuthorized).toHaveBeenCalledTimes(1);
    expect(mockFilterAuthorized).toHaveBeenCalledWith('10', 'standard', ['integration-1']);
    expect(Object.keys(mockRowSelect.mock.calls[0][0])).toEqual([
      'owned_by_organization_id',
      'owned_by_user_id',
      'pr_number',
      'pr_head_sha',
      'pr_observations',
    ]);
    expect(mockOrderBy).toHaveBeenCalledTimes(1);
    expect(mockOrderBy.mock.calls[0]).toHaveLength(3);
    expect(mockLock).toHaveBeenCalledWith('update');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const [value, condition, fromClause] = mockUpdate.mock.calls[0];
    expect(new PgDialect().sqlToQuery(value.updated_at).sql).toBe('now()');
    expect(new PgDialect().sqlToQuery(value.pr_observations).sql).toBe('updates.pr_observations');
    const updated = extractUpdates(fromClause);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      owned_by_organization_id: null,
      owned_by_user_id: 'oauth/user',
      pr_number: 7,
    });
    expect(getPrObservationSummary(updated[0].pr_observations, head)?.checks).toEqual({
      total: 1,
      failed: 1,
      passed: 0,
      pending: 0,
      skipped: 0,
      unknown: 0,
      complete: false,
    });
    const query = new PgDialect().sqlToQuery(condition);
    expect(query.params).toEqual(expect.arrayContaining(['https://github.com/owner/repo']));
    expect(query.sql).toContain('updates.owned_by_organization_id is not null');
    expect(query.sql).toContain('updates.owned_by_user_id is not null');
    const rowQuery = new PgDialect().sqlToQuery(mockRows.mock.calls[0][0]);
    expect(rowQuery.params).toEqual(
      expect.arrayContaining(['oauth/user', 'https://github.com/owner/repo', head])
    );
    expect(rowQuery.sql).toContain('"owned_by_organization_id" is null');
  });
  it('observes every separately authorized shared-installation tenant in one transaction and update', async () => {
    mockIntegrations.mockResolvedValue([
      integration,
      {
        ...integration,
        id: 'integration-2',
        owned_by_user_id: null,
        owned_by_organization_id: 'org-2',
      },
    ]);
    mockLock.mockResolvedValue([
      cache,
      {
        ...cache,
        owned_by_user_id: null,
        owned_by_organization_id: 'org-2',
        pr_number: 8,
      },
    ]);
    await observePrWebhook(input);
    expect(mockFilterAuthorized).toHaveBeenCalledTimes(1);
    expect(mockFilterAuthorized).toHaveBeenCalledWith('10', 'standard', [
      'integration-1',
      'integration-2',
    ]);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockLock).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const updated = extractUpdates(mockUpdate.mock.calls[0][2]);
    expect(updated.map(row => row.owned_by_user_id ?? row.owned_by_organization_id)).toEqual([
      'oauth/user',
      'org-2',
    ]);
    const rowQuery = new PgDialect().sqlToQuery(mockRows.mock.calls[0][0]);
    expect(rowQuery.params).toEqual(expect.arrayContaining(['oauth/user', 'org-2']));
  });
  it('applies a single set-based update for multiple changed PR rows', async () => {
    mockLock.mockResolvedValue([
      { ...cache, pr_number: 7 },
      { ...cache, pr_number: 8 },
      { ...cache, pr_number: 9 },
    ]);
    await observePrWebhook(input);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const updated = extractUpdates(mockUpdate.mock.calls[0][2]);
    expect(updated.map(row => row.pr_number)).toEqual([7, 8, 9]);
  });
  it('persists resolution/reopening actions against a previously fetched thread without GitHub reads', async () => {
    let observations = {
      ...createEmptyPrObservations(),
      threadsObserved: true,
      threadsComplete: true,
      threads: [{ rootId: '100', threadId: 'PRRT_100', state: 'unresolved' as const }],
    };
    for (const [action, count] of [
      ['resolved', 0],
      ['unresolved', 1],
      ['resolved', 0],
    ] as const) {
      mockLock.mockResolvedValueOnce([{ ...cache, pr_observations: observations }]);
      await observePrWebhook({
        eventType: 'pull_request_review_thread',
        appType: 'standard',
        payload: {
          installation: { id: 10 },
          repository: payload.repository,
          action,
          pull_request: { number: 7 },
          thread: { node_id: 'PRRT_100', comments: [{ id: 100 }] },
        },
      });
      observations = extractUpdates(mockUpdate.mock.calls.at(-1)?.[2])[0]
        .pr_observations as typeof observations;
      expect(getPrObservationSummary(observations, head)).toMatchObject({
        unresolvedThreads: count,
        threadsComplete: true,
        truncated: false,
      });
      expect(observations.threads).toHaveLength(1);
    }
    expect(mockFilterAuthorized).toHaveBeenCalledTimes(3);
  });
  it('filters repository membership in SQL and skips unavailable associations', async () => {
    await observePrWebhook(input);
    const query = new PgDialect().sqlToQuery(mockIntegrations.mock.calls[0][0]);
    expect(query.sql).toContain('"repository_access" =');
    expect(query.sql).toContain('jsonb_typeof');
    expect(query.sql).toContain('jsonb_array_elements');
    expect(query.sql).toContain("repo->>'id'");
    expect(query.sql).toContain("lower(repo->>'full_name')");
    expect(query.params).toEqual(expect.arrayContaining(['all', 'selected', '20', 'owner/repo']));

    mockIntegrations.mockClear();
    await observePrWebhook({
      ...input,
      payload: { ...payload, repository: { id: 20, full_name: 'Owner/Repo' } },
    });
    const mixedCaseQuery = new PgDialect().sqlToQuery(mockIntegrations.mock.calls[0][0]);
    expect(mixedCaseQuery.params).toContain('owner/repo');
    expect(mixedCaseQuery.params).not.toContain('Owner/Repo');

    jest.clearAllMocks();
    mockIntegrations.mockResolvedValue([]);
    await observePrWebhook(input);
    expect(mockFilterAuthorized).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();

    mockIntegrations.mockResolvedValue([integration]);
    mockFilterAuthorized.mockResolvedValueOnce([]);
    await observePrWebhook(input);
    expect(mockFilterAuthorized).toHaveBeenCalledTimes(1);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
  it('skips transactions when no authorized integration has a valid XOR owner', async () => {
    mockIntegrations.mockResolvedValue([
      {
        ...integration,
        id: 'integration-both',
        owned_by_user_id: 'oauth/user',
        owned_by_organization_id: 'org-1',
      },
    ]);
    await observePrWebhook(input);
    expect(mockFilterAuthorized).toHaveBeenCalledTimes(1);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
  it('skips the observations UPDATE when an event does not change stored state', async () => {
    const event = normalizePrObservationEvent('status', payload);
    const reduced = event && reducePrObservation(null, head, event);
    if (!event || !reduced) throw new Error('expected initial observations');
    const observations = JSON.parse(JSON.stringify(reduced));
    mockLock.mockResolvedValue([{ ...cache, pr_observations: observations }]);
    await observePrWebhook(input);
    expect(mockUpdate).not.toHaveBeenCalled();

    await observePrWebhook({
      ...input,
      payload: { ...payload, id: 99, updated_at: '2026-10-21T11:00:00Z' },
    });
    expect(mockUpdate).not.toHaveBeenCalled();

    const threadPayload = {
      installation: { id: 10 },
      repository: payload.repository,
      action: 'resolved',
      pull_request: { number: 7 },
      thread: { node_id: 'PRRT_100', comments: [{ id: 100 }] },
    };
    const threadEvent = normalizePrObservationEvent('pull_request_review_thread', threadPayload);
    if (!threadEvent) throw new Error('expected thread event');
    const threadState = reducePrObservation(observations, head, threadEvent);
    if (!threadState) throw new Error('expected thread state');
    mockLock.mockResolvedValue([
      { ...cache, pr_observations: JSON.parse(JSON.stringify(threadState)) },
    ]);
    await observePrWebhook({
      ...input,
      eventType: 'pull_request_review_thread',
      payload: threadPayload,
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });
  it('updates observations when the stored value is unparseable', async () => {
    mockLock.mockResolvedValue([{ ...cache, pr_observations: { legacy: true } }]);
    await observePrWebhook(input);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });
  it('skips integration authorization and locking when no cached PR matches the event', async () => {
    mockPrecheckRows.mockResolvedValueOnce([]);
    await observePrWebhook(input);
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(mockIntegrationSelect).not.toHaveBeenCalled();
    expect(mockIntegrations).not.toHaveBeenCalled();
    expect(mockFilterAuthorized).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockLock).not.toHaveBeenCalled();
  });
  it('prechecks the cached PR with indexed check and thread predicates', async () => {
    await observePrWebhook(input);
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(mockPrecheck.mock.calls[0][1]).toBe(1);
    const checkQuery = new PgDialect().sqlToQuery(mockPrecheck.mock.calls[0][0] as SQL);
    expect(checkQuery.sql).toContain('"pr_number" is not null');
    expect(checkQuery.sql).toContain('"pr_head_sha" is not null');
    expect(checkQuery.sql).toContain('"pr_head_sha" =');
    expect(checkQuery.params).toEqual(
      expect.arrayContaining(['https://github.com/owner/repo', head])
    );

    jest.clearAllMocks();
    mockPrecheckRows.mockResolvedValue([{ git_url: 'https://github.com/owner/repo' }]);
    await observePrWebhook({
      ...input,
      eventType: 'pull_request_review_thread',
      payload: {
        installation: { id: 10 },
        repository: payload.repository,
        action: 'resolved',
        pull_request: { number: 7 },
        thread: { node_id: 'PRRT_100', comments: [{ id: 100 }] },
      },
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(mockPrecheck.mock.calls[0][1]).toBe(1);
    const threadQuery = new PgDialect().sqlToQuery(mockPrecheck.mock.calls[0][0] as SQL);
    expect(threadQuery.sql).toContain('"pr_number" is not null');
    expect(threadQuery.sql).toContain('"pr_number" =');
    expect(threadQuery.sql).not.toContain('"pr_head_sha" =');
    expect(threadQuery.params).toEqual(
      expect.arrayContaining(['https://github.com/owner/repo', 7])
    );
  });
  it('propagates precheck failures for webhook retry', async () => {
    mockPrecheckRows.mockRejectedValueOnce(new Error('precheck unavailable'));
    await expect(observePrWebhook(input)).rejects.toThrow('precheck unavailable');
    expect(mockIntegrations).not.toHaveBeenCalled();
    expect(mockFilterAuthorized).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });
  it('still authorizes a matching cached PR row owned by another tenant without writing', async () => {
    mockLock.mockResolvedValue([]);
    await observePrWebhook(input);
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(mockFilterAuthorized).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
  it('never creates cache records or processes unrelated events', async () => {
    mockLock.mockResolvedValue([]);
    await observePrWebhook(input);
    expect(mockUpdate).not.toHaveBeenCalled();
    jest.clearAllMocks();
    await observePrWebhook({ ...input, eventType: 'issue_comment' });
    expect(mockIntegrations).not.toHaveBeenCalled();
    expect(mockFilterAuthorized).not.toHaveBeenCalled();
  });
  it('propagates transient failures for webhook retry', async () => {
    mockFilterAuthorized.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(observePrWebhook(input)).rejects.toThrow('database unavailable');
    mockUpdate.mockRejectedValueOnce(new Error('write failed'));
    await expect(observePrWebhook(input)).rejects.toThrow('write failed');
  });
});
