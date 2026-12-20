const mockIntegrations = jest.fn();
const mockIntegrationSelect = jest.fn();
const mockRows = jest.fn();
const mockRowSelect = jest.fn();
const mockLock = jest.fn();
const mockUpdate = jest.fn();
const mockAuthorize = jest.fn();
const mockTransaction = jest.fn();
const mockTx = {
  select: (selection: unknown) => {
    mockRowSelect(selection);
    return {
      from: () => ({
        where: (condition: unknown) => {
          mockRows(condition);
          return { for: mockLock };
        },
      }),
    };
  },
  update: () => ({
    set: (value: unknown) => ({ where: (condition: unknown) => mockUpdate(value, condition) }),
  }),
};
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (selection: unknown) => {
      mockIntegrationSelect(selection);
      return { from: () => ({ where: mockIntegrations }) };
    },
    transaction: (callback: (tx: typeof mockTx) => Promise<void>) => mockTransaction(callback),
  },
}));
jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: (...args: unknown[]) => mockAuthorize(...args),
  GitHubRuntimeAuthorizationError: class extends Error {},
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import { GitHubRuntimeAuthorizationError } from '@/lib/integrations/github/runtime-authorization';
import { observePrWebhook } from './pr-observations-webhook';
import {
  createEmptyPrObservations,
  getPrObservationSummary,
  normalizePrObservationEvent,
  reducePrObservation,
} from './pr-observations';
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
  git_url: 'https://github.com/owner/repo',
  pr_number: 7,
  pr_head_sha: head,
  pr_observations: null,
};
const input = { eventType: 'status', payload, appType: 'standard' as const };
describe('passive PR webhook observer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIntegrations.mockResolvedValue([integration]);
    mockLock.mockResolvedValue([cache]);
    mockAuthorize.mockResolvedValue(undefined);
    mockUpdate.mockResolvedValue(undefined);
    mockTransaction.mockImplementation(callback => callback(mockTx));
  });
  it('authorizes the association and locks tenant/repository-scoped rows', async () => {
    await observePrWebhook(input);
    expect(Object.keys(mockIntegrationSelect.mock.calls[0][0])).toEqual([
      'id',
      'owned_by_organization_id',
      'owned_by_user_id',
    ]);
    expect(Object.keys(mockRowSelect.mock.calls[0][0])).toEqual([
      'pr_number',
      'pr_head_sha',
      'pr_observations',
    ]);
    expect(mockAuthorize).toHaveBeenCalledWith('10', 'standard', 'integration-1', 'agent');
    expect(mockLock).toHaveBeenCalledWith('update');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const [value, condition] = mockUpdate.mock.calls[0];
    expect(getPrObservationSummary(value.pr_observations, head)?.checks).toEqual({
      total: 1,
      failed: 1,
      passed: 0,
      pending: 0,
      skipped: 0,
      unknown: 0,
      complete: false,
    });
    const query = new PgDialect().sqlToQuery(condition);
    expect(query.params).toEqual(
      expect.arrayContaining(['oauth/user', 'https://github.com/owner/repo', 7])
    );
    expect(query.sql).toContain('"owned_by_organization_id" is null');
    expect(new PgDialect().sqlToQuery(mockRows.mock.calls[0][0]).params).toContain(head);
  });
  it('observes every separately authorized shared-installation tenant', async () => {
    mockIntegrations.mockResolvedValue([
      integration,
      {
        ...integration,
        id: 'integration-2',
        owned_by_user_id: null,
        owned_by_organization_id: 'org-2',
      },
    ]);
    await observePrWebhook(input);
    expect(mockAuthorize).toHaveBeenCalledTimes(2);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(new PgDialect().sqlToQuery(mockUpdate.mock.calls[1][1]).params).toContain('org-2');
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
      observations = mockUpdate.mock.calls.at(-1)?.[0].pr_observations;
      expect(getPrObservationSummary(observations, head)).toMatchObject({
        unresolvedThreads: count,
        threadsComplete: true,
        truncated: false,
      });
      expect(observations.threads).toHaveLength(1);
    }
    expect(mockAuthorize).toHaveBeenCalledTimes(3);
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
    expect(mockAuthorize).not.toHaveBeenCalled();
    mockIntegrations.mockResolvedValue([integration]);
    mockAuthorize.mockRejectedValueOnce(new GitHubRuntimeAuthorizationError());
    await observePrWebhook(input);
    expect(mockTransaction).not.toHaveBeenCalled();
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
  it('never creates cache records or processes unrelated events', async () => {
    mockLock.mockResolvedValue([]);
    await observePrWebhook(input);
    expect(mockUpdate).not.toHaveBeenCalled();
    jest.clearAllMocks();
    await observePrWebhook({ ...input, eventType: 'issue_comment' });
    expect(mockIntegrations).not.toHaveBeenCalled();
  });
  it('propagates transient failures for webhook retry', async () => {
    mockAuthorize.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(observePrWebhook(input)).rejects.toThrow('database unavailable');
    mockUpdate.mockRejectedValueOnce(new Error('write failed'));
    await expect(observePrWebhook(input)).rejects.toThrow('write failed');
  });
});
