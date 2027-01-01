import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { inspect } from 'util';
import { PgDialect } from 'drizzle-orm/pg-core';
import { security_findings, security_analysis_owner_state } from '@kilocode/db/schema';
import { SecurityAuditLogAction } from '@kilocode/db/schema-types';
import type * as analysisDbModule from './security-analysis';

const mockReturning = jest.fn() as jest.MockedFunction<(...args: unknown[]) => Promise<unknown>>;
const mockWhere: jest.Mock = jest.fn(() => ({ returning: mockReturning }));
const mockSet: jest.Mock = jest.fn(() => ({ where: mockWhere }));
const mockUpdate: jest.Mock = jest.fn(() => ({ set: mockSet }));
const mockCaptureException: jest.Mock = jest.fn();

const mockTxSelectLimit = jest.fn() as jest.MockedFunction<
  (...args: unknown[]) => Promise<unknown>
>;
const mockTxSelectFor = jest.fn(() => ({ limit: mockTxSelectLimit }));
const mockTxSelectWhere: jest.Mock = jest.fn(() => ({
  limit: mockTxSelectLimit,
  for: mockTxSelectFor,
}));
const mockTxSelectFrom: jest.Mock = jest.fn(() => ({ where: mockTxSelectWhere }));
const mockTxSelect: jest.Mock = jest.fn(() => ({ from: mockTxSelectFrom }));

const mockTxUpdateReturning = jest.fn() as jest.MockedFunction<
  (...args: unknown[]) => Promise<unknown>
>;
const mockTxUpdateWhere: jest.Mock = jest.fn(() => ({ returning: mockTxUpdateReturning }));
const mockTxUpdateSet: jest.Mock = jest.fn(() => ({ where: mockTxUpdateWhere }));
const mockTxUpdate: jest.Mock = jest.fn(() => ({ set: mockTxUpdateSet }));
const mockTxExecute = jest.fn() as jest.MockedFunction<(...args: unknown[]) => Promise<unknown>>;

const mockAuditReturning = jest.fn() as jest.MockedFunction<
  (...args: unknown[]) => Promise<unknown>
>;
const mockAuditOnConflictDoNothing: jest.Mock = jest.fn(() => ({ returning: mockAuditReturning }));
const mockAuditValues: jest.Mock = jest.fn(() => ({
  onConflictDoNothing: mockAuditOnConflictDoNothing,
}));
const mockAuditInsert: jest.Mock = jest.fn(() => ({ values: mockAuditValues }));

const mockOwnerOnConflictDoUpdate = jest.fn(async (_config: unknown) => undefined);
const mockOwnerValues: jest.Mock = jest.fn(() => ({
  onConflictDoUpdate: mockOwnerOnConflictDoUpdate,
}));
const mockOwnerInsert: jest.Mock = jest.fn(() => ({ values: mockOwnerValues }));

const mockTx = {
  select: mockTxSelect,
  update: mockTxUpdate,
  insert: mockAuditInsert,
  execute: mockTxExecute,
};
const mockTransaction = jest.fn(async (callback: (tx: typeof mockTx) => Promise<unknown>) =>
  callback(mockTx)
);

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    update: mockUpdate,
    transaction: mockTransaction,
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));

let cleanupStaleAnalyses: typeof analysisDbModule.cleanupStaleAnalyses;
let enqueueBacklogFindings: typeof analysisDbModule.enqueueBacklogFindings;
let tryReserveAnalysisRestartSlot: typeof analysisDbModule.tryReserveAnalysisRestartSlot;
let tryReserveAnalysisStartSlot: typeof analysisDbModule.tryReserveAnalysisStartSlot;
let updateAnalysisStatus: typeof analysisDbModule.updateAnalysisStatus;
let upsertOwnerAutoAnalysisEnabledAt: typeof analysisDbModule.upsertOwnerAutoAnalysisEnabledAt;

beforeAll(async () => {
  ({
    cleanupStaleAnalyses,
    enqueueBacklogFindings,
    tryReserveAnalysisRestartSlot,
    tryReserveAnalysisStartSlot,
    updateAnalysisStatus,
    upsertOwnerAutoAnalysisEnabledAt,
  } = await import('./security-analysis'));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockReturning.mockImplementation(async () => []);
  mockTxSelectLimit.mockImplementation(async () => []);
  mockTxUpdateReturning.mockImplementation(async () => []);
  mockTxExecute.mockImplementation(async () => ({ rows: [{ total: 0 }] }));
  mockAuditReturning.mockImplementation(async () => [{ id: 'audit-1' }]);
});

describe('cleanupStaleAnalyses', () => {
  it('adds anti-join exclusion for queue-owned pending/running rows', async () => {
    await cleanupStaleAnalyses(30);

    expect(mockWhere).toHaveBeenCalledTimes(1);
    const whereArg = mockWhere.mock.calls[0][0];
    const serialized = inspect(whereArg, { depth: 10 });
    expect(serialized).toContain('security_analysis_queue');
    expect(serialized).toContain('pending');
    expect(serialized).toContain('running');
  });
});

describe('inflight analysis count query', () => {
  const findingId = '22222222-2222-4222-8222-222222222222';

  it('sums two disjoint literal-status scalar subqueries in a single statement', async () => {
    mockTxSelectLimit.mockResolvedValueOnce([{ id: 'owner-state-1' }]);
    mockTxExecute.mockResolvedValueOnce({ rows: [{ total: 2 }] });

    const reservation = await tryReserveAnalysisStartSlot({ userId: 'user-1' }, findingId, 2);

    expect(reservation).toEqual({ reserved: false, reason: 'cap', currentCount: 2, limit: 2 });
    expect(mockTxExecute).toHaveBeenCalledTimes(1);

    const { sql: text, params } = new PgDialect().sqlToQuery(
      mockTxExecute.mock.calls[0]?.[0] as never
    );
    expect(text).not.toMatch(/left\s+join/i);
    expect(text).not.toMatch(/count\s*\(\s*distinct/i);
    expect(text.match(/FROM\s+"security_findings"/g)).toHaveLength(1);
    expect(text).toMatch(
      /"security_findings"\."analysis_status"\s+IN\s+\('pending',\s*'running'\)/
    );
    expect(text).toMatch(
      /"security_analysis_queue"\."queue_status"\s+IN\s+\('pending',\s*'running'\)/
    );
    expect(text).toMatch(/"security_findings"\."analysis_status"\s+IS\s+NULL/);
    expect(text).toMatch(/INNER JOIN\s+"security_findings"/);
    expect(text).toContain('"security_findings"."owned_by_user_id" =');
    expect(text).toContain('"security_analysis_queue"."owned_by_user_id" =');
    expect(params).not.toContain('pending');
    expect(params).not.toContain('running');
    expect(text).not.toContain('<>');
  });

  it('excludes the restarted finding from both arms and scopes org owners', async () => {
    mockTxSelectLimit.mockResolvedValueOnce([{ id: 'owner-state-1' }]);
    mockTxExecute.mockResolvedValueOnce({ rows: [{ total: 1 }] });

    const reservation = await tryReserveAnalysisRestartSlot(
      { organizationId: '00000000-0000-4000-8000-000000000001' },
      findingId,
      2
    );

    expect(reservation).toEqual({ reserved: true });
    expect(mockTxExecute).toHaveBeenCalledTimes(1);

    const { sql: text, params } = new PgDialect().sqlToQuery(
      mockTxExecute.mock.calls[0]?.[0] as never
    );
    expect(text).toContain('"security_findings"."id" <>');
    expect(text).toContain('"security_analysis_queue"."finding_id" <>');
    expect(text).toContain('"security_findings"."owned_by_organization_id" =');
    expect(text).toContain('"security_analysis_queue"."owned_by_organization_id" =');
    expect(params.filter(param => param === findingId)).toHaveLength(2);
  });
});

describe('retired web sync queue policy surface', () => {
  it('does not expose obsolete sync queue policy helpers', async () => {
    const analysisDb = await import('./security-analysis');

    expect('getOwnerAutoAnalysisEnabledAt' in analysisDb).toBe(false);
    expect('isFindingEligibleForAutoAnalysis' in analysisDb).toBe(false);
    expect('syncAutoAnalysisQueueForFinding' in analysisDb).toBe(false);
    expect('dequeueSupersededFindings' in analysisDb).toBe(false);
  });
});

describe('updateAnalysisStatus telemetry', () => {
  it('captures the update field names without their values', async () => {
    mockReturning.mockImplementationOnce(async () => {
      throw new Error('update failed');
    });

    await expect(
      updateAnalysisStatus('finding-1', 'running', {
        sessionId: 'session-1',
        error: 'analysis error sentinel',
        analysis: {
          sandboxAnalysis: { rawMarkdown: 'analysis content sentinel' },
        } as never,
      })
    ).rejects.toThrow('update failed');

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [, context] = mockCaptureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, string>; extra: Record<string, unknown> },
    ];
    expect(context).toEqual({
      tags: { operation: 'updateAnalysisStatus' },
      extra: {
        findingId: 'finding-1',
        status: 'running',
        updatedFields: ['sessionId', 'error', 'analysis'],
      },
    });
    expect(JSON.stringify(context)).not.toContain('sentinel');
  });
});

describe('updateAnalysisStatus terminal projections and audit events', () => {
  const findingId = '11111111-1111-4111-8111-111111111111';
  const terminalFindingRow = {
    id: findingId,
    source: 'dependabot',
    source_id: '42',
    repo_full_name: 'acme/repo',
    title: 'Prototype Pollution',
    severity: 'high',
    status: 'open',
    package_name: 'lodash',
    package_ecosystem: 'npm',
    manifest_path: 'package.json',
    patched_version: '4.17.21',
    ghsa_id: null,
    cve_id: null,
    cwe_ids: null,
    cvss_score: '7.5',
    dependabot_html_url: 'https://github.com/acme/repo/security/dependabot/42',
    first_detected_at: '2026-01-15T00:00:00.000Z',
    fixed_at: null,
    sla_due_at: null,
    session_id: 'session-1',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    analysis_completed_at: '2026-01-15T01:00:00.000Z',
  };

  const expectedReturningKeys = [
    'id',
    'source',
    'source_id',
    'repo_full_name',
    'title',
    'severity',
    'status',
    'package_name',
    'package_ecosystem',
    'manifest_path',
    'patched_version',
    'ghsa_id',
    'cve_id',
    'cwe_ids',
    'cvss_score',
    'dependabot_html_url',
    'first_detected_at',
    'fixed_at',
    'sla_due_at',
    'session_id',
    'owned_by_user_id',
    'owned_by_organization_id',
    'analysis_completed_at',
  ];

  it('selects only analysis_status and returns only audit fields on terminal updates', async () => {
    mockTxSelectLimit.mockResolvedValueOnce([{ analysis_status: 'running' }]);
    mockTxUpdateReturning.mockResolvedValueOnce([terminalFindingRow]);

    await expect(updateAnalysisStatus(findingId, 'completed')).resolves.toBe(true);

    const selectProjection = mockTxSelect.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selectProjection).toBeDefined();
    expect(Object.keys(selectProjection)).toEqual(['analysis_status']);
    expect(selectProjection.analysis_status).toBe(security_findings.analysis_status);

    const returningProjection = mockTxUpdateReturning.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(returningProjection).toBeDefined();
    const returningKeys = Object.keys(returningProjection);
    expect([...returningKeys].sort()).toEqual([...expectedReturningKeys].sort());
    const findingColumns = security_findings as unknown as Record<string, unknown>;
    for (const key of expectedReturningKeys) {
      expect(returningProjection[key]).toBe(findingColumns[key]);
    }
    expect(returningProjection).not.toHaveProperty('analysis');
    expect(returningProjection).not.toHaveProperty('raw_data');
    expect(returningProjection).not.toHaveProperty('description');
  });

  it('emits the audit event fields for completed and failed transitions', async () => {
    mockTxSelectLimit.mockResolvedValue([{ analysis_status: 'running' }]);
    mockTxUpdateReturning.mockResolvedValue([terminalFindingRow]);
    mockAuditReturning.mockResolvedValue([{ id: 'audit-1' }]);

    await expect(
      updateAnalysisStatus(findingId, 'completed', {
        analysis: {
          correlationId: 'corr-1',
          triage: { suggestedAction: 'dismiss' },
        } as never,
      })
    ).resolves.toBe(true);

    await expect(updateAnalysisStatus(findingId, 'failed')).resolves.toBe(true);

    expect(mockAuditValues).toHaveBeenCalledTimes(2);
    const [completedAudit, failedAudit] = mockAuditValues.mock.calls.map(
      call => call[0] as Record<string, unknown>
    );

    for (const audit of [completedAudit, failedAudit]) {
      expect(audit.owned_by_user_id).toBe('user-1');
      expect(audit.owned_by_organization_id).toBeNull();
      expect(audit.resource_id).toBe(findingId);
      expect(audit.finding_id).toBe(findingId);
      expect(audit.finding_snapshot).toMatchObject({
        finding_id: findingId,
        source: 'dependabot',
        source_id: '42',
        repo_full_name: 'acme/repo',
        title: 'Prototype Pollution',
        session_id: 'session-1',
      });
      expect(audit.before_state).toEqual({ analysis_status: 'running' });
      expect(audit.occurred_at).toBe('2026-01-15T01:00:00.000Z');
      expect(typeof audit.event_key).toBe('string');
      expect(audit.event_key).toContain(findingId);
    }

    expect(completedAudit.action).toBe(SecurityAuditLogAction.FindingAnalysisCompleted);
    expect(completedAudit.after_state).toEqual({
      analysis_status: 'completed',
      suggested_action: 'dismiss',
    });
    expect(completedAudit.metadata).toEqual({ correlation_id: 'corr-1' });

    expect(failedAudit.action).toBe(SecurityAuditLogAction.FindingAnalysisFailed);
    expect(failedAudit.after_state).toEqual({ analysis_status: 'failed' });
    expect(failedAudit.metadata).toEqual({
      failure_code: 'analysis_failed',
      session_id: 'session-1',
    });
  });

  it('returns false without writing an audit event when the finding is missing or superseded', async () => {
    mockTxSelectLimit.mockResolvedValueOnce([]);
    await expect(updateAnalysisStatus(findingId, 'completed')).resolves.toBe(false);
    expect(mockTxUpdate).not.toHaveBeenCalled();
    expect(mockAuditInsert).not.toHaveBeenCalled();

    mockTxSelectLimit.mockResolvedValueOnce([{ analysis_status: 'running' }]);
    mockTxUpdateReturning.mockResolvedValueOnce([]);
    await expect(updateAnalysisStatus(findingId, 'failed')).resolves.toBe(false);
    expect(mockAuditInsert).not.toHaveBeenCalled();
  });
});

describe('upsertOwnerAutoAnalysisEnabledAt', () => {
  const ownerTx = () => ({ insert: mockOwnerInsert }) as never;
  const lastConflictConfig = () =>
    mockOwnerOnConflictDoUpdate.mock.calls.at(-1)?.[0] as {
      target: unknown;
      targetWhere: unknown;
      set: Record<string, unknown>;
      setWhere?: unknown;
    };

  it('targets org partial unique index and preserves boundary by default', async () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    await upsertOwnerAutoAnalysisEnabledAt({ organizationId: orgId }, ownerTx());

    expect(mockOwnerValues).toHaveBeenCalledTimes(1);
    expect(mockOwnerValues.mock.calls[0]?.[0]).toMatchObject({
      owned_by_organization_id: orgId,
      owned_by_user_id: null,
    });

    const config = lastConflictConfig();
    expect(config.target).toBe(security_analysis_owner_state.owned_by_organization_id);
    expect(new PgDialect().sqlToQuery(config.targetWhere as never).sql).toContain(
      '"security_analysis_owner_state"."owned_by_organization_id" is not null'
    );
    expect(config.set.auto_analysis_enabled_at).toBeDefined();
    expect(config.set.updated_at).toBeDefined();
    expect(new PgDialect().sqlToQuery(config.setWhere as never).sql).toContain(
      '"security_analysis_owner_state"."auto_analysis_enabled_at" is null'
    );
  });

  it('targets user partial unique index and resets unconditionally on overwrite', async () => {
    await upsertOwnerAutoAnalysisEnabledAt({ userId: 'user-1' }, ownerTx(), { overwrite: true });

    expect(mockOwnerValues.mock.calls[0]?.[0]).toMatchObject({
      owned_by_organization_id: null,
      owned_by_user_id: 'user-1',
    });

    const config = lastConflictConfig();
    expect(config.target).toBe(security_analysis_owner_state.owned_by_user_id);
    expect(new PgDialect().sqlToQuery(config.targetWhere as never).sql).toContain(
      '"security_analysis_owner_state"."owned_by_user_id" is not null'
    );
    expect(config.setWhere).toBeUndefined();
  });
});

describe('enqueueBacklogFindings', () => {
  it('writes admitted_config_revision into the queue rows', async () => {
    const mockExecute = jest.fn(async (_query: unknown) => ({ rows: [{ id: 'a' }, { id: 'b' }] }));

    const count = await enqueueBacklogFindings({
      owner: { userId: 'user-1' },
      autoAnalysisMinSeverity: 'high',
      tx: { execute: mockExecute } as never,
      admittedConfigRevision: 7,
    });

    expect(count).toBe(2);
    const serialized = inspect(mockExecute.mock.calls[0]?.[0], { depth: 10 });
    expect(serialized).toContain('admitted_config_revision');
    expect(serialized).toContain('7');
  });

  it.each([
    ['critical', 0],
    ['high', 1],
    ['medium', 2],
    ['all', 3],
  ] as const)(
    'binds the expected severity threshold rank (%s -> %i) into the SQL filter',
    async (autoAnalysisMinSeverity, expectedRank) => {
      const mockExecute = jest.fn(async (_query: unknown) => ({ rows: [{ id: 'a' }] }));

      await enqueueBacklogFindings({
        owner: { userId: 'user-1' },
        autoAnalysisMinSeverity,
        tx: { execute: mockExecute } as never,
        admittedConfigRevision: 7,
      });

      const { sql: text, params } = new PgDialect().sqlToQuery(
        mockExecute.mock.calls[0]?.[0] as never
      );
      const match = text.match(/END\s*<=\s*\$(\d+)/);
      expect(match).not.toBeNull();
      const thresholdParam = params[Number(match![1]) - 1];
      expect(thresholdParam).toBe(expectedRank);
    }
  );
});
