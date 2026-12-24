import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import { resolveSecurityAgentModels } from '../types.js';
import {
  claimRowsForOwner,
  clearSupersededAnalysisStatus,
  discoverDueOwners,
  getAnalysisQueueLifecycleState,
  getSecurityFindingStatusById,
  getSecurityFindingsByIds,
  parseSecurityConfig,
  reconcileStaleAnalysisQueueRows,
  resolveAutoAnalysisActor,
  settlePreparedActiveRestartClaim,
  transitionManualAnalysisQueueFromStart,
  updateQueueFromPending,
} from './queries.js';

const dialect = new PgDialect();

function createClaimDb(responses: Array<{ rows: unknown[] }>) {
  const execute = vi.fn(async (_query: SQL): Promise<{ rows: unknown[] }> => {
    return responses.shift() ?? { rows: [] };
  });
  const tx = { execute };
  const db = {
    execute,
    transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) =>
      callback(tx)
    ),
  };
  return { db: db as never, execute };
}

function render(execute: ReturnType<typeof createClaimDb>['execute'], index: number) {
  return dialect.sqlToQuery(execute.mock.calls[index]![0]);
}

function createActorDb(
  rows: Array<{ id: string; api_token_pepper: string | null; role?: string }>
) {
  const state = {
    selectCount: 0,
    where: [] as SQL[],
    orderBy: [] as SQL[],
    limit: null as number | null,
  };
  const db = {
    select: () => {
      state.selectCount++;
      const builder = {
        from: () => builder,
        innerJoin: () => builder,
        where: (condition: SQL) => {
          state.where.push(condition);
          return builder;
        },
        orderBy: (...order: SQL[]) => {
          state.orderBy = order;
          return builder;
        },
        limit: async (count: number) => {
          state.limit = count;
          return rows;
        },
      };
      return builder;
    },
  };
  return { db: db as never, state };
}

describe('resolveAutoAnalysisActor', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';

  it('resolves org owners and member fallback from one prioritized query', async () => {
    const ownerActor = createActorDb([
      { id: 'user-1', api_token_pepper: 'pepper-1', role: 'owner' },
    ]);
    const ownerResult = await resolveAutoAnalysisActor(ownerActor.db, {
      type: 'org',
      id: orgId,
    });

    expect(ownerResult).toEqual({
      user: { id: 'user-1', api_token_pepper: 'pepper-1' },
      mode: 'owner',
    });
    expect(ownerActor.state.selectCount).toBe(1);
    expect(ownerActor.state.limit).toBe(1);
    expect(dialect.sqlToQuery(ownerActor.state.where[0]!).sql).toMatch(
      /organization_memberships.*role.*in \(/
    );
    const prioritySql = dialect.sqlToQuery(ownerActor.state.orderBy[0]!).sql;
    expect(prioritySql).toContain('CASE WHEN');
    expect(prioritySql).toContain('owner');
    expect(ownerActor.state.orderBy).toHaveLength(3);

    const memberActor = createActorDb([
      { id: 'user-2', api_token_pepper: 'pepper-2', role: 'member' },
    ]);
    const memberResult = await resolveAutoAnalysisActor(memberActor.db, {
      type: 'org',
      id: orgId,
    });

    expect(memberResult).toEqual({
      user: { id: 'user-2', api_token_pepper: 'pepper-2' },
      mode: 'member_fallback',
    });
    expect(memberActor.state.selectCount).toBe(1);
  });

  it('returns null when no eligible org actor exists', async () => {
    const empty = createActorDb([]);
    await expect(
      resolveAutoAnalysisActor(empty.db, { type: 'org', id: orgId })
    ).resolves.toBeNull();
    expect(empty.state.selectCount).toBe(1);
  });

  it('keeps the single user lookup and owner mode for user-owned queues', async () => {
    const user = createActorDb([{ id: 'user-1', api_token_pepper: 'pepper-1' }]);
    const userResult = await resolveAutoAnalysisActor(user.db, { type: 'user', id: 'user-1' });
    expect(userResult).toEqual({
      user: { id: 'user-1', api_token_pepper: 'pepper-1' },
      mode: 'owner',
    });
    expect(user.state.selectCount).toBe(1);
    expect(user.state.orderBy).toHaveLength(0);
  });
});

describe('parseSecurityConfig', () => {
  it('preserves legacy model fallback when phase-specific models are absent', () => {
    const config = parseSecurityConfig({ model_slug: 'legacy/model' });

    expect(resolveSecurityAgentModels(config)).toEqual({
      triageModel: 'legacy/model',
      analysisModel: 'legacy/model',
      remediationModel: 'kilo-auto/efficient',
    });
  });
});

describe('discoverDueOwners', () => {
  const orgIdA = '00000000-0000-4000-8000-000000000001';
  const orgIdB = '00000000-0000-4000-8000-000000000002';

  it('returns no owners without querying when the limit is not positive', async () => {
    const { db, execute } = createClaimDb([]);

    await expect(discoverDueOwners(db, 0)).resolves.toEqual([]);
    await expect(discoverDueOwners(db, -3)).resolves.toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('stops after org owners fill the limit and uses a recursive index scan', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ owner_id: orgIdA }, { owner_id: orgIdB }] }]);

    await expect(discoverDueOwners(db, 2)).resolves.toEqual([
      { type: 'org', id: orgIdA },
      { type: 'org', id: orgIdB },
    ]);

    expect(execute).toHaveBeenCalledTimes(1);
    const query = render(execute, 0);
    expect(query.sql).toContain('WITH RECURSIVE due_org_owners');
    expect(query.sql).toContain('ORDER BY q.owned_by_organization_id ASC');
    expect(query.sql).toContain('NOT EXISTS');
    expect(query.sql).toContain('blocked_until > now()');
    expect(query.sql).toContain('owner_id::text');
    expect(query.sql).not.toContain('SELECT DISTINCT');
    expect(query.sql).not.toContain('LEFT JOIN');
    expect(query.sql).not.toMatch(/owned_by_organization_id\s*=\s*[^\s]+\s*OR\b/i);
    expect(query.params).toEqual([2, 2]);
  });

  it('queries users with the remaining limit and compares user ids as text', async () => {
    const { db, execute } = createClaimDb([
      { rows: [{ owner_id: orgIdA }] },
      { rows: [{ owner_id: 'oauth-user-1' }, { owner_id: 'zeta-user' }] },
    ]);

    await expect(discoverDueOwners(db, 3)).resolves.toEqual([
      { type: 'org', id: orgIdA },
      { type: 'user', id: 'oauth-user-1' },
      { type: 'user', id: 'zeta-user' },
    ]);

    expect(execute).toHaveBeenCalledTimes(2);
    const userQuery = render(execute, 1);
    expect(userQuery.sql).toContain('WITH RECURSIVE due_user_owners');
    expect(userQuery.sql).toContain('ORDER BY q.owned_by_user_id ASC');
    expect(userQuery.sql).toContain('NOT EXISTS');
    expect(userQuery.sql).not.toContain('::uuid');
    expect(userQuery.sql).not.toContain('SELECT DISTINCT');
    expect(userQuery.params).toEqual([2, 2]);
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

describe('updateQueueFromPending', () => {
  it('guards releases from clearing the unconfirmed registration marker', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ attempt_count: 0 }] }]);

    const result = await updateQueueFromPending(db, {
      rowId: 'queue-row-1',
      claimToken: 'claim-token',
      status: 'queued',
      failureCode: null,
      errorMessage: null,
      incrementAttempt: false,
      nextRetryAt: null,
      preserveUnconfirmedRegistrationMarker: true,
    });

    expect(result).toEqual({ updated: true, attemptCount: 0 });
    expect(execute).toHaveBeenCalledTimes(1);
    const query = render(execute, 0);
    expect(query.sql).toContain('failure_code IS DISTINCT FROM');
    expect(query.sql).toContain("failure_code IS DISTINCT FROM 'START_CALL_AMBIGUOUS'");
    expect(query.sql).toContain('last_error_redacted IS DISTINCT FROM');
    expect(query.sql).toContain('UPDATE security_findings');
    expect(query.sql).toContain(
      "analysis_status = CASE WHEN analysis_status = 'pending' THEN NULL ELSE analysis_status END"
    );
    expect(query.sql).toContain("analysis->>'resultReadAttempt'");
    expect(query.sql).toContain('sha256');
    expect(query.params).toContain(true);
    expect(query.params).toContain('claim-token');
    expect(query.params).toContain(UNCONFIRMED_SESSION_REGISTRATION_MESSAGE);
  });

  it('does not guard ordinary queue transitions', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ attempt_count: 1 }] }]);

    await updateQueueFromPending(db, {
      rowId: 'queue-row-1',
      claimToken: 'claim-token',
      status: 'failed',
      failureCode: 'INVALID_CONFIG',
      errorMessage: 'invalid configuration',
      incrementAttempt: true,
      nextRetryAt: null,
    });

    const query = render(execute, 0);
    expect(query.sql).toContain('failure_code IS DISTINCT FROM');
    expect(query.sql).toContain('UPDATE security_findings');
    expect(query.sql).toContain(
      "analysis_status = CASE WHEN analysis_status = 'pending' THEN NULL ELSE analysis_status END"
    );
    expect(query.sql).toContain("analysis->>'resultReadAttempt'");
    expect(query.params).toContain(false);
  });

  it('leaves active analysis runs untouched for skipped-already-in-progress outcomes', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ attempt_count: 0 }] }]);

    await updateQueueFromPending(db, {
      rowId: 'queue-row-1',
      claimToken: 'claim-token',
      status: 'completed',
      failureCode: 'SKIPPED_ALREADY_IN_PROGRESS',
      errorMessage: null,
      incrementAttempt: false,
      nextRetryAt: null,
    });

    const query = render(execute, 0);
    expect(query.sql).toContain('UPDATE security_findings');
    expect(query.sql).toContain('analysis_status = analysis_status');
    expect(query.sql).not.toContain("WHEN analysis_status = 'pending'");
  });
});

describe('pending manual queue settlements', () => {
  it('projects pending finding state atomically when a manual start aborts', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ attempt_count: 0, finding_id: 'f-1' }] }]);

    await transitionManualAnalysisQueueFromStart(db, {
      findingId: 'f-1',
      claimToken: 'claim-1',
      status: 'failed',
      failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      errorMessage: 'GitHub token unavailable',
    });

    const query = render(execute, 0);
    expect(query.sql).toContain('UPDATE security_analysis_queue');
    expect(query.sql).toContain('UPDATE security_findings');
    expect(query.sql).toContain(
      "analysis_status = CASE WHEN analysis_status = 'pending' THEN NULL ELSE analysis_status END"
    );
    expect(query.sql.indexOf('UPDATE security_analysis_queue')).toBeLessThan(
      query.sql.indexOf('UPDATE security_findings')
    );
  });

  it('projects pending finding state atomically when settling a prepared restart claim', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ attempt_count: 0, finding_id: 'f-1' }] }]);

    await settlePreparedActiveRestartClaim(db, {
      findingId: 'f-1',
      commandId: 'command-1',
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: 'token unavailable',
    });

    const query = render(execute, 0);
    expect(query.sql).toContain('claimed_by_job_id = $');
    expect(query.sql).toContain('UPDATE security_findings');
    expect(query.sql).toContain(
      "analysis_status = CASE WHEN analysis_status = 'pending' THEN NULL ELSE analysis_status END"
    );
    expect(query.sql).toContain("analysis->>'resultReadAttempt'");
    expect(query.sql).toContain('sha256');
  });

  it('settles a superseded claim and clears its finding projection in one statement', async () => {
    const { db, execute } = createClaimDb([{ rows: [{ updated_count: 1 }] }]);

    await clearSupersededAnalysisStatus(db, { findingId: 'f-1', claimToken: 'claim-1' });

    const query = render(execute, 0);
    expect(query.sql).toContain("queue_status = 'completed'");
    expect(query.sql).toContain("failure_code = 'SKIPPED_NO_LONGER_ELIGIBLE'");
    expect(query.sql).toContain('analysis_status = NULL');
    expect(query.sql).toContain("analysis_status IN ('pending', 'running')");
    expect(query.sql.indexOf('UPDATE security_analysis_queue')).toBeLessThan(
      query.sql.indexOf('UPDATE security_findings')
    );
  });
});

describe('getAnalysisQueueLifecycleState', () => {
  it('reads the canonical queue status and claim token for one finding', async () => {
    const select = vi.fn((_selection: object) => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ queueStatus: 'running', claimToken: 'claim-1' }],
        }),
      }),
    }));

    await expect(getAnalysisQueueLifecycleState({ select } as never, 'finding-1')).resolves.toEqual(
      { queueStatus: 'running', claimToken: 'claim-1' }
    );
    expect(Object.keys(select.mock.calls[0]![0]).sort()).toEqual(['claimToken', 'queueStatus']);
  });

  it('returns null when no queue row exists for a legacy finding', async () => {
    const select = vi.fn(() => ({
      from: () => ({
        where: () => ({ limit: async () => [] }),
      }),
    }));

    await expect(
      getAnalysisQueueLifecycleState({ select } as never, 'finding-1')
    ).resolves.toBeNull();
  });
});

describe('getSecurityFindingsByIds', () => {
  function createFindingDb(rows: unknown[]) {
    const where = vi.fn(async (_condition: SQL) => rows);
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    return { db: { select } as never, select, where };
  }

  it('returns an empty map without querying for empty input', async () => {
    const { db, select } = createFindingDb([]);

    const result = await getSecurityFindingsByIds(db, []);

    expect(result.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });

  it('deduplicates ids and loads findings in a single query', async () => {
    const rows = [{ id: 'finding-1' }, { id: 'finding-2' }];
    const { db, select, where } = createFindingDb(rows);

    const result = await getSecurityFindingsByIds(db, ['finding-1', 'finding-2', 'finding-1']);

    expect(select).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledTimes(1);
    const query = dialect.sqlToQuery(where.mock.calls[0]![0]);
    expect(query.sql).toContain('"security_findings"."id" in');
    expect(query.params).toEqual(['finding-1', 'finding-2']);
    expect(result.size).toBe(2);
    expect(result.get('finding-1')).toBe(rows[0]);
    expect(result.get('finding-2')).toBe(rows[1]);
  });
});

describe('reconcileStaleAnalysisQueueRows', () => {
  it('heals settled projections and requeues or fails only stale active rows', async () => {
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
    const statements = [0, 1, 2, 3, 4].map(
      index => dialect.sqlToQuery(execute.mock.calls[index]![0]).sql
    );
    expect(statements[0]).toMatch(/queue_status\s*=\s*security_findings\.analysis_status/i);
    expect(statements[0]).toContain("analysis_status IN ('completed', 'failed', 'running')");
    expect(statements[1]).toContain('START_CALL_AMBIGUOUS');
    expect(statements[2]).toContain("queue_status = 'queued'");
    expect(statements[3]).toMatch(/queue_status\s*=\s*security_findings\.analysis_status/i);
    expect(statements[3]).toContain("analysis_status IN ('completed', 'failed')");
    expect(statements[4]).toContain("failure_code = 'RUN_LOST'");
    expect(statements[4]).toContain("analysis_status = 'running'");
    expect(statements[4]).toContain('UPDATE security_findings');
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
    expect(execute).toHaveBeenCalledTimes(5);
  });
});

describe('getSecurityFindingStatusById', () => {
  it('selects only the scalar status column and returns null when absent', async () => {
    const select = vi.fn((_selection: object) => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    }));

    await expect(
      getSecurityFindingStatusById({ select } as never, 'finding-1')
    ).resolves.toBeNull();

    expect(Object.keys(select.mock.calls[0]![0])).toEqual(['status']);
  });
});
