import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { resolveSecurityAgentModels } from '../types.js';
import {
  claimRowsForOwner,
  parseSecurityConfig,
  reconcileStaleAnalysisQueueRows,
  resolveAutoAnalysisActor,
} from './queries.js';

const dialect = new PgDialect();

function createClaimDb(responses: Array<{ rows: unknown[] }>) {
  const execute = vi.fn(async (_query: SQL): Promise<{ rows: unknown[] }> => {
    return responses.shift() ?? { rows: [] };
  });
  const tx = { execute };
  const db = {
    transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) =>
      callback(tx)
    ),
  };
  return { db: db as never, execute };
}

function render(execute: ReturnType<typeof createClaimDb>['execute'], index: number) {
  return dialect.sqlToQuery(execute.mock.calls[index]![0]);
}

function createSelectDb(rows: unknown[]) {
  const query: { where?: SQL; orderBy: SQL[] } = { orderBy: [] };
  const select = vi.fn(() => {
    const builder = {
      from: vi.fn(() => builder),
      innerJoin: vi.fn(() => builder),
      where: vi.fn((condition: SQL) => {
        query.where = condition;
        return builder;
      }),
      orderBy: vi.fn((...conditions: SQL[]) => {
        query.orderBy = conditions;
        return builder;
      }),
      limit: vi.fn(async () => rows),
    };
    return builder;
  });
  return { db: { select } as never, select, query };
}

describe('parseSecurityConfig', () => {
  it('preserves legacy model fallback when phase-specific models are absent', () => {
    const config = parseSecurityConfig({ model_slug: 'legacy/model' });

    expect(resolveSecurityAgentModels(config)).toEqual({
      triageModel: 'legacy/model',
      analysisModel: 'legacy/model',
      remediationModel: 'legacy/model',
    });
  });
});

describe('claimRowsForOwner', () => {
  const enabledConfig = { auto_analysis_enabled: true };
  const stateRow = {
    blocked_until: null,
    auto_analysis_enabled_at: '2026-01-01T00:00:00.000Z',
  };

  it('consolidates hot-path owner claims into three round trips', async () => {
    const claimedRow = {
      id: 'queue-row-1',
      finding_id: 'finding-1',
      claim_token: 'claim-token',
      attempt_count: 0,
      owned_by_organization_id: null,
      owned_by_user_id: 'user-1',
    };
    const { db, execute } = createClaimDb([
      { rows: [stateRow] },
      {
        rows: [
          {
            config: enabledConfig,
            is_enabled: true,
            total_inflight: 0,
            auto_inflight: 0,
          },
        ],
      },
      { rows: [claimedRow] },
    ]);

    const result = await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-1' },
      jobId: 'job-1',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(3);
    expect(result.rows).toEqual([claimedRow]);
    expect(result.isAgentEnabled).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.config.auto_analysis_enabled).toBe(true);
    expect(result.autoAnalysisEnabledAt).toBe('2026-01-01T00:00:00.000Z');

    const statements = [0, 1, 2].map(index => render(execute, index));
    expect(statements[0]!.sql).toContain('FOR UPDATE');
    expect(statements[0]!.sql).not.toContain('INSERT');
    expect(statements[1]!.sql).toContain('LEFT JOIN LATERAL');
    expect(statements[1]!.sql).toContain('security_findings');
    expect(statements[1]!.sql).toContain('security_analysis_queue');
    expect(statements[2]!.sql).toContain('UPDATE security_analysis_queue');
    expect(statements[2]!.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(statements.map(statement => statement.sql).join(' ')).not.toContain('::uuid');
  });

  it('matches org ids as uuid and user ids as text', async () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    const enabledResponse = {
      rows: [
        {
          config: enabledConfig,
          is_enabled: true,
          total_inflight: 0,
          auto_inflight: 0,
        },
      ],
    };
    const org = createClaimDb([{ rows: [{ ...stateRow }] }, enabledResponse, { rows: [] }]);
    await claimRowsForOwner(org.db, {
      owner: { type: 'org', id: orgId },
      jobId: 'job-org',
      maxPerOwner: 5,
    });
    const orgStatements = [0, 1, 2].map(index => render(org.execute, index));
    expect(orgStatements[0]!.sql).toContain('owned_by_organization_id = $1::uuid');
    expect(orgStatements[0]!.params).toEqual([orgId]);
    expect(orgStatements[1]!.sql).toContain('owned_by_organization_id = $');
    expect(orgStatements[1]!.sql).toContain('::uuid');
    expect(orgStatements[2]!.sql).toMatch(/owned_by_organization_id = \$\d+::uuid/);

    const user = createClaimDb([{ rows: [{ ...stateRow }] }, enabledResponse, { rows: [] }]);
    await claimRowsForOwner(user.db, {
      owner: { type: 'user', id: 'oauth-user-without-uuid' },
      jobId: 'job-user',
      maxPerOwner: 5,
    });
    const userStatements = [0, 1, 2].map(index => render(user.execute, index));
    expect(userStatements[0]!.sql).toContain('owned_by_user_id = $1');
    expect(userStatements[0]!.sql).not.toContain('::uuid');
    expect(userStatements[1]!.sql).not.toContain('::uuid');
    expect(userStatements[1]!.params).toContain('oauth-user-without-uuid');
    expect(userStatements[2]!.sql).not.toContain('::uuid');
  });

  it('creates missing owner state and re-locks on the cold path', async () => {
    const { db, execute } = createClaimDb([
      { rows: [] },
      { rows: [] },
      { rows: [stateRow] },
      {
        rows: [
          {
            config: enabledConfig,
            is_enabled: true,
            total_inflight: 0,
            auto_inflight: 0,
          },
        ],
      },
      { rows: [] },
    ]);

    await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-cold' },
      jobId: 'job-cold',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(5);
    const firstLock = render(execute, 0);
    const insert = render(execute, 1);
    const secondLock = render(execute, 2);
    expect(firstLock.sql).toContain('FOR UPDATE');
    expect(insert.sql).toContain('INSERT INTO security_analysis_owner_state');
    expect(insert.sql).toContain('ON CONFLICT DO NOTHING');
    expect(insert.params).toContain('user-cold');
    expect(secondLock.sql).toContain('FOR UPDATE');
  });

  it('short-circuits inflight queries for blocked owners in two round trips', async () => {
    const { db, execute } = createClaimDb([
      { rows: [{ ...stateRow, blocked_until: '2999-01-01T00:00:00.000Z' }] },
      {
        rows: [
          {
            config: enabledConfig,
            is_enabled: true,
            total_inflight: 99,
            auto_inflight: 99,
          },
        ],
      },
    ]);

    const result = await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-blocked' },
      jobId: 'job-blocked',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.blocked).toBe(true);
    expect(result.rows).toEqual([]);
    const combined = render(execute, 1);
    expect(combined.sql).toContain('CASE');
    expect(combined.params).toContain(true);
  });

  it('short-circuits inflight queries for disabled agents in two round trips', async () => {
    const { db, execute } = createClaimDb([
      { rows: [stateRow] },
      {
        rows: [
          {
            config: enabledConfig,
            is_enabled: false,
            total_inflight: 99,
            auto_inflight: 99,
          },
        ],
      },
    ]);

    const result = await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-disabled' },
      jobId: 'job-disabled',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.isAgentEnabled).toBe(false);
    expect(result.config.auto_analysis_enabled).toBe(true);
    expect(result.rows).toEqual([]);
  });

  it('returns default config when the agent config row is missing', async () => {
    const { db, execute } = createClaimDb([
      { rows: [stateRow] },
      {
        rows: [
          {
            config: null,
            is_enabled: true,
            total_inflight: 0,
            auto_inflight: 0,
          },
        ],
      },
    ]);

    const result = await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-no-config' },
      jobId: 'job-no-config',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.isAgentEnabled).toBe(true);
    expect(result.config.auto_analysis_enabled).toBe(false);
    expect(result.rows).toEqual([]);
  });

  it('clamps the claim limit by the remaining owner concurrency cap', async () => {
    const { db, execute } = createClaimDb([
      { rows: [stateRow] },
      {
        rows: [
          {
            config: enabledConfig,
            is_enabled: true,
            total_inflight: 2,
            auto_inflight: 0,
          },
        ],
      },
      { rows: [] },
    ]);

    await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-capped' },
      jobId: 'job-capped',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(3);
    const update = render(execute, 2);
    expect(update.params.at(-1)).toBe(1);
  });

  it('returns without claiming when the auto-analysis cap is exhausted', async () => {
    const { db, execute } = createClaimDb([
      { rows: [stateRow] },
      {
        rows: [
          {
            config: enabledConfig,
            is_enabled: true,
            total_inflight: 0,
            auto_inflight: 2,
          },
        ],
      },
    ]);

    const result = await claimRowsForOwner(db, {
      owner: { type: 'user', id: 'user-at-cap' },
      jobId: 'job-at-cap',
      maxPerOwner: 5,
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.rows).toEqual([]);
    expect(result.isAgentEnabled).toBe(true);
    expect(result.config.auto_analysis_enabled).toBe(true);
  });
});

describe('resolveAutoAnalysisActor', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';

  function expectCombinedOrgLookup(select: ReturnType<typeof createSelectDb>['select']) {
    expect(select).toHaveBeenCalledTimes(1);
    const query = select.mock.results[0]!.value;
    return query;
  }

  it('resolves an org owner with one prioritized query', async () => {
    const actorRow = { id: 'user-owner', api_token_pepper: 'pepper-owner', role: 'owner' };
    const { db, select, query } = createSelectDb([actorRow]);

    const result = await resolveAutoAnalysisActor(db, { type: 'org', id: orgId });

    expectCombinedOrgLookup(select);
    expect(result).toEqual({
      user: { id: 'user-owner', api_token_pepper: 'pepper-owner' },
      mode: 'owner',
    });
    expect(result?.user).not.toHaveProperty('role');

    const where = dialect.sqlToQuery(query.where!);
    expect(where.sql).toContain('"organization_memberships"."role" in (');
    expect(where.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(where.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(where.params).toContain(orgId);
    expect(where.params).toContain('owner');
    expect(where.params).toContain('member');

    expect(query.orderBy).toHaveLength(3);
    const priority = dialect.sqlToQuery(query.orderBy[0]!);
    expect(priority.sql).toContain('case when');
    expect(priority.sql).toContain("= 'owner' then 0 else 1 end");
    expect(dialect.sqlToQuery(query.orderBy[1]!).sql).toContain(
      '"kilocode_users"."created_at" asc'
    );
    expect(dialect.sqlToQuery(query.orderBy[2]!).sql).toContain('"kilocode_users"."id" asc');
  });

  it('keeps the user-owned lookup as a single select', async () => {
    const actorRow = {
      id: 'user-owner',
      email: 'owner@example.com',
      name: 'Owner',
      api_token_pepper: 'pepper-owner',
    };
    const { db, select } = createSelectDb([actorRow]);

    await expect(
      resolveAutoAnalysisActor(db, { type: 'user', id: 'user-owner' })
    ).resolves.toEqual({ user: actorRow, mode: 'owner' });
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('falls back to a member with the same single query', async () => {
    const actorRow = { id: 'user-member', api_token_pepper: null, role: 'member' };
    const { db, select } = createSelectDb([actorRow]);

    const result = await resolveAutoAnalysisActor(db, { type: 'org', id: orgId });

    expectCombinedOrgLookup(select);
    expect(result).toEqual({
      user: { id: 'user-member', api_token_pepper: null },
      mode: 'member_fallback',
    });
    expect(result?.user).not.toHaveProperty('role');
  });

  it('returns null when no eligible org actor exists', async () => {
    const { db, select } = createSelectDb([]);

    await expect(resolveAutoAnalysisActor(db, { type: 'org', id: orgId })).resolves.toBeNull();
    expectCombinedOrgLookup(select);
  });
});

describe('reconcileStaleAnalysisQueueRows', () => {
  it('reports requeued stale pending rows and failed stale running rows', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'pending-row' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'running-row' }, { id: 'running-row-2' }] });

    await expect(reconcileStaleAnalysisQueueRows({ execute } as never)).resolves.toEqual({
      requeuedPendingCount: 1,
      failedRunningCount: 2,
    });
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it('leaves fresh rows untouched when reconciliation queries return no stale rows', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(reconcileStaleAnalysisQueueRows({ execute } as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });
  });
});
