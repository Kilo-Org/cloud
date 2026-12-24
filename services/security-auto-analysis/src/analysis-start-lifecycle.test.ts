import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import type * as SecurityFindingAuditModule from '@kilocode/worker-utils/security-finding-audit';
import { insertSecurityFindingAuditEvent } from '@kilocode/worker-utils/security-finding-audit';
import {
  settleSupersededAnalysisAttempt,
  transitionAnalysisCallbackLifecycle,
  transitionAnalysisStartLifecycle,
  transitionPendingAnalysisClaim,
} from './analysis-start-lifecycle.js';
import type { SecurityFindingAnalysis } from './types.js';

vi.mock('@kilocode/worker-utils/security-finding-audit', async importOriginal => {
  const actual = await importOriginal<typeof SecurityFindingAuditModule>();
  return {
    ...actual,
    insertSecurityFindingAuditEvent: vi.fn(async () => ({ inserted: true, id: 'audit-event-id' })),
  };
});

const FINDING_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'test-user';

const findingRow = {
  id: FINDING_ID,
  owned_by_user_id: USER_ID,
  owned_by_organization_id: null,
  repo_full_name: 'kilo/repo',
  source: 'dependabot',
  source_id: 'source-1',
  title: 'Finding title',
  severity: 'high',
  status: 'open',
  package_name: 'pkg',
  package_ecosystem: 'npm',
  manifest_path: null,
  patched_version: null,
  ghsa_id: null,
  cve_id: null,
  cwe_ids: null,
  cvss_score: null,
  dependabot_html_url: null,
  first_detected_at: '2026-01-01T00:00:00.000Z',
  fixed_at: null,
  sla_due_at: null,
  session_id: null,
  analysis_completed_at: '2026-01-02T00:00:00.000Z',
};

const triageAnalysis: SecurityFindingAnalysis = {
  triage: {
    needsSandboxAnalysis: false,
    needsSandboxReasoning: 'No sandbox required',
    suggestedAction: 'manual_review',
    confidence: 'high',
    triageAt: '2026-01-01T00:00:00.000Z',
  },
  analyzedAt: '2026-01-01T00:01:00.000Z',
  modelUsed: 'triage/model',
  triageModel: 'triage/model',
  analysisModel: 'analysis/model',
  triggeredByUserId: USER_ID,
  correlationId: 'correlation-1',
};

function createFakeDb(rowsByCall: unknown[][]) {
  const dialect = new PgDialect();
  const statements: string[] = [];
  const transactionStatements: string[] = [];
  const execute = vi.fn(async (statement: SQL) => {
    statements.push(dialect.sqlToQuery(statement).sql);
    return { rows: rowsByCall.shift() ?? [] };
  });
  const transactionExecute = vi.fn(async (statement: SQL) => {
    transactionStatements.push(dialect.sqlToQuery(statement).sql);
    return { rows: rowsByCall.shift() ?? [] };
  });
  const tx = { execute: transactionExecute };
  const transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(tx));
  return {
    db: { execute, transaction } as never,
    execute,
    transaction,
    tx,
    transactionExecute,
    statements,
    transactionStatements,
  };
}

function expectNoJsonPayloadProjection(sqlText: string) {
  const withoutScalarReads = sqlText.replace(/analysis->>'[^']*'/g, '');
  const withoutWrite = withoutScalarReads.replace(/analysis\s*=\s*\$[^,\s]+::jsonb/g, '');
  expect(withoutWrite).not.toMatch(/\banalysis\b/);
  expect(withoutWrite).not.toMatch(/\braw_data\b/);
  expect(sqlText).not.toMatch(/\bSELECT\s+\*/i);
  expect(sqlText).not.toMatch(/\bRETURNING\s+\*/i);
  const clauses = sqlText.split(/\bRETURNING\b/i).slice(1);
  expect(clauses.length).toBeGreaterThan(0);
  for (const rawClause of clauses) {
    const clause = rawClause.split(')')[0] ?? '';
    expect(clause).not.toMatch(/\*/);
    expect(clause).not.toMatch(/\banalysis\b/);
    expect(clause).not.toMatch(/\braw_data\b/);
  }
}

function cteBody(sqlText: string, cteName: string) {
  const header = new RegExp(`\\b${cteName}\\s+AS MATERIALIZED\\s*\\(`, 'i').exec(sqlText);
  if (!header) throw new Error(`Missing CTE ${cteName}`);
  const start = header.index + header[0].length;
  let depth = 1;
  for (let index = start; index < sqlText.length; index++) {
    const char = sqlText[index];
    if (char === '(') depth++;
    else if (char === ')') {
      depth--;
      if (depth === 0) return sqlText.slice(start, index);
    }
  }
  throw new Error(`Unterminated CTE ${cteName}`);
}

function expectQueueLockBeforeFindingsLock(sqlText: string) {
  const queueHeader = /\b(active_queue|queue_lock)\s+AS MATERIALIZED\b/i.exec(sqlText);
  expect(queueHeader).not.toBeNull();
  expect(cteBody(sqlText, queueHeader![1]!)).toMatch(/\bFOR UPDATE\b/i);
  expect(sqlText).not.toMatch(/\bprevious_finding\b/i);
  const findingsUpdate = sqlText.search(/\bUPDATE security_findings\b/i);
  expect(findingsUpdate).toBeGreaterThan(queueHeader!.index);
  expect((sqlText.match(/\bFOR UPDATE\b/gi) ?? []).length).toBe(1);
}

beforeEach(() => {
  vi.mocked(insertSecurityFindingAuditEvent).mockClear();
});

describe('analysis lifecycle transition query shape', () => {
  it('settles already-terminal callbacks with one guarded UPDATE and no transaction', async () => {
    const fake = createFakeDb([[{ id: 'queue-1' }]]);

    await expect(
      transitionAnalysisCallbackLifecycle(fake.db, {
        findingId: FINDING_ID,
        attemptToken: 'attempt-1',
        outcome: {
          type: 'already-terminal',
          findingStatus: 'completed',
          failureCode: null,
          errorMessage: null,
        },
      })
    ).resolves.toEqual({ status: 'already-terminal' });

    expect(fake.transaction).not.toHaveBeenCalled();
    expect(fake.execute).toHaveBeenCalledTimes(1);
    expect(fake.statements[0]).toMatch(/^\s*UPDATE security_analysis_queue/);
    expect(fake.statements[0]).not.toMatch(/SELECT/i);
  });

  it('reports stale attempts when the guarded queue UPDATE matches no row', async () => {
    const fake = createFakeDb([[]]);

    await expect(
      transitionAnalysisCallbackLifecycle(fake.db, {
        findingId: FINDING_ID,
        attemptToken: 'stale-attempt',
        outcome: {
          type: 'already-terminal',
          findingStatus: 'failed',
          failureCode: 'UPSTREAM_5XX',
          errorMessage: 'upstream failed',
        },
      })
    ).resolves.toEqual({ status: 'stale-attempt' });

    expect(fake.execute).toHaveBeenCalledTimes(1);
  });

  it('settles superseded callbacks with one CTE statement and no transaction', async () => {
    const fake = createFakeDb([[{ updated_count: 1 }]]);

    await expect(
      transitionAnalysisCallbackLifecycle(fake.db, {
        findingId: FINDING_ID,
        attemptToken: 'attempt-1',
        outcome: { type: 'superseded' },
      })
    ).resolves.toEqual({ status: 'superseded' });

    expect(fake.transaction).not.toHaveBeenCalled();
    expect(fake.execute).toHaveBeenCalledTimes(1);
    expect(fake.statements[0]).toContain('queue_update');
    expect(fake.statements[0]).toContain('finding_update');
    expect(fake.statements[0]).toContain('SKIPPED_NO_LONGER_ELIGIBLE');
  });

  it('collapses terminal callback writes into one CTE without JSONB projections', async () => {
    const fake = createFakeDb([
      [
        {
          active_count: 1,
          eligible_count: 1,
          previous_analysis_status: 'running',
          ...findingRow,
        },
      ],
    ]);

    await expect(
      transitionAnalysisCallbackLifecycle(fake.db, {
        findingId: FINDING_ID,
        attemptToken: 'attempt-1',
        outcome: { type: 'completed', analysis: triageAnalysis },
      })
    ).resolves.toEqual({ status: 'completed' });

    expect(fake.transaction).toHaveBeenCalledTimes(1);
    expect(fake.execute).not.toHaveBeenCalled();
    expect(fake.transactionExecute).toHaveBeenCalledTimes(1);
    expectQueueLockBeforeFindingsLock(fake.transactionStatements[0]!);
    expect(cteBody(fake.transactionStatements[0]!, 'active_queue')).toMatch(/\bqueue_status\b/i);
    expectNoJsonPayloadProjection(fake.transactionStatements[0]!);

    expect(insertSecurityFindingAuditEvent).toHaveBeenCalledTimes(1);
    const [auditDb, input] = vi.mocked(insertSecurityFindingAuditEvent).mock.calls[0]!;
    expect(auditDb).toBe(fake.tx);
    expect(input).toMatchObject({
      action: SecurityAuditLogAction.FindingAnalysisCompleted,
      sourceContext: SecurityFindingAuditSourceContext.AnalysisWorker,
      beforeState: { analysis_status: 'running' },
      afterState: {
        analysis_status: 'completed',
        suggested_action: 'manual_review',
        confidence: 'high',
      },
    });
  });

  it('returns stale-attempt for a terminal callback whose queue lock matches nothing', async () => {
    const fake = createFakeDb([
      [
        {
          active_count: 0,
          eligible_count: 0,
          previous_analysis_status: null,
        },
      ],
    ]);

    await expect(
      transitionAnalysisCallbackLifecycle(fake.db, {
        findingId: FINDING_ID,
        attemptToken: 'stale-terminal',
        outcome: { type: 'failed', errorMessage: 'failed', failureCode: 'UPSTREAM_5XX' },
      })
    ).resolves.toEqual({ status: 'stale-attempt' });

    expect(fake.transaction).toHaveBeenCalledTimes(1);
    expect(fake.execute).not.toHaveBeenCalled();
    expect(fake.transactionExecute).toHaveBeenCalledTimes(1);
    expect(insertSecurityFindingAuditEvent).not.toHaveBeenCalled();
  });

  it('applies sandbox-running starts in one CTE statement without a transaction', async () => {
    const fake = createFakeDb([[{ from_state: 'pending', attempt_count: 1, updated_count: 1 }]]);

    await expect(
      transitionAnalysisStartLifecycle(fake.db, {
        claim: {
          source: 'scheduled',
          findingId: FINDING_ID,
          queueRowId: 'queue-1',
          claimToken: 'attempt-1',
        },
        outcome: {
          type: 'sandbox-running',
          cloudAgentSessionId: 'cloud-session-1',
          kiloSessionId: 'kilo-session-1',
        },
      })
    ).resolves.toEqual({ transitioned: true, fromState: 'pending', attemptCount: 1 });

    expect(fake.transaction).not.toHaveBeenCalled();
    expect(fake.execute).toHaveBeenCalledTimes(1);
    const sqlText = fake.statements[0]!;
    expect(sqlText).toContain('queue_lock');
    expect(sqlText).toContain('finding_update');
    expect(sqlText.indexOf('FROM security_analysis_queue')).toBeLessThan(
      sqlText.indexOf('UPDATE security_findings')
    );
    expectNoJsonPayloadProjection(sqlText);
    expect(insertSecurityFindingAuditEvent).not.toHaveBeenCalled();
  });

  it('requeues retryable start failures in one CTE statement without a transaction', async () => {
    const fake = createFakeDb([[{ from_state: 'running', attempt_count: 1, updated_count: 1 }]]);

    await expect(
      transitionAnalysisStartLifecycle(fake.db, {
        claim: {
          source: 'scheduled',
          findingId: FINDING_ID,
          queueRowId: 'queue-1',
          claimToken: 'attempt-1',
        },
        outcome: {
          type: 'start-failed',
          errorMessage: 'timeout',
          queueStatus: 'queued',
          failureCode: 'NETWORK_TIMEOUT',
          incrementAttempt: true,
          nextRetryAt: '2026-01-02T00:05:00.000Z',
        },
      })
    ).resolves.toEqual({ transitioned: true, fromState: 'running', attemptCount: 1 });

    expect(fake.transaction).not.toHaveBeenCalled();
    expect(fake.execute).toHaveBeenCalledTimes(1);
    expect(fake.statements[0]).toMatch(/claim_token = NULL/);
    expect(insertSecurityFindingAuditEvent).not.toHaveBeenCalled();
  });

  it('rejects guarded start transitions without writing an audit event', async () => {
    const fake = createFakeDb([[{ from_state: null, attempt_count: null, updated_count: 0 }]]);

    await expect(
      transitionAnalysisStartLifecycle(fake.db, {
        claim: {
          source: 'scheduled',
          findingId: FINDING_ID,
          queueRowId: 'queue-1',
          claimToken: 'stale',
        },
        outcome: {
          type: 'sandbox-running',
          cloudAgentSessionId: 'cloud-session-1',
          kiloSessionId: 'kilo-session-1',
        },
      })
    ).resolves.toEqual({ transitioned: false });

    expect(fake.transaction).not.toHaveBeenCalled();
    expect(fake.execute).toHaveBeenCalledTimes(1);
    expect(insertSecurityFindingAuditEvent).not.toHaveBeenCalled();
  });

  it('rejects guarded terminal start transitions without writing an audit event', async () => {
    const fake = createFakeDb([
      [
        {
          from_state: null,
          attempt_count: null,
          updated_count: 0,
          previous_analysis_status: null,
        },
      ],
    ]);

    await expect(
      transitionAnalysisStartLifecycle(fake.db, {
        claim: {
          source: 'scheduled',
          findingId: FINDING_ID,
          queueRowId: 'queue-1',
          claimToken: 'stale',
        },
        outcome: {
          type: 'triage-only-completed',
          analysis: triageAnalysis,
        },
      })
    ).resolves.toEqual({ transitioned: false });

    expect(fake.transaction).toHaveBeenCalledTimes(1);
    expect(fake.execute).not.toHaveBeenCalled();
    expect(fake.transactionExecute).toHaveBeenCalledTimes(1);
    expect(insertSecurityFindingAuditEvent).not.toHaveBeenCalled();
  });

  it('collapses terminal start writes into one transaction CTE plus audit', async () => {
    const fake = createFakeDb([
      [
        {
          from_state: 'pending',
          attempt_count: 0,
          updated_count: 1,
          previous_analysis_status: 'pending',
          ...findingRow,
        },
      ],
    ]);

    await expect(
      transitionAnalysisStartLifecycle(fake.db, {
        claim: {
          source: 'manual',
          findingId: FINDING_ID,
          claimToken: 'attempt-1',
        },
        outcome: {
          type: 'triage-only-completed',
          analysis: triageAnalysis,
        },
      })
    ).resolves.toEqual({ transitioned: true, fromState: 'pending', attemptCount: 0 });

    expect(fake.transaction).toHaveBeenCalledTimes(1);
    expect(fake.execute).not.toHaveBeenCalled();
    expect(fake.transactionExecute).toHaveBeenCalledTimes(1);
    expectQueueLockBeforeFindingsLock(fake.transactionStatements[0]!);
    expect(cteBody(fake.transactionStatements[0]!, 'queue_lock')).toMatch(/\bqueue_status\b/i);
    expectNoJsonPayloadProjection(fake.transactionStatements[0]!);
    expect(insertSecurityFindingAuditEvent).toHaveBeenCalledTimes(1);
    const [auditDb, input] = vi.mocked(insertSecurityFindingAuditEvent).mock.calls[0]!;
    expect(auditDb).toBe(fake.tx);
    expect(input).toMatchObject({
      action: SecurityAuditLogAction.FindingAnalysisCompleted,
      beforeState: { analysis_status: 'pending' },
      afterState: { analysis_status: 'completed' },
    });
  });
});

describe('canonical queue lifecycle helpers', () => {
  it('projects pending finding state atomically when settling a pending claim', async () => {
    const fake = createFakeDb([[{ attempt_count: 2, finding_id: FINDING_ID }]]);

    await expect(
      transitionPendingAnalysisClaim(fake.db, {
        queueWhere: sql`id = ${'queue-1'}::uuid AND queue_status = 'pending'`,
        queueSet: sql`queue_status = ${'queued'}, claim_token = NULL`,
        targetQueueStatus: 'queued',
      })
    ).resolves.toEqual([{ attempt_count: 2, finding_id: FINDING_ID }]);

    const sqlText = fake.statements[0]!;
    expect(sqlText).toContain('UPDATE security_analysis_queue');
    expect(sqlText).toContain('UPDATE security_findings');
    expect(sqlText).toContain(
      "analysis_status = CASE WHEN analysis_status = 'pending' THEN NULL ELSE analysis_status END"
    );
    expect(sqlText.indexOf('UPDATE security_analysis_queue')).toBeLessThan(
      sqlText.indexOf('UPDATE security_findings')
    );
    expectNoJsonPayloadProjection(sqlText);
  });

  it('clears a pending projection only when it was pinned by the settled claim', async () => {
    const fake = createFakeDb([[{ attempt_count: 0, finding_id: FINDING_ID }]]);

    await transitionPendingAnalysisClaim(fake.db, {
      queueWhere: sql`id = ${'queue-1'}::uuid`,
      queueSet: sql`queue_status = ${'queued'}`,
      targetQueueStatus: 'queued',
    });

    const sqlText = fake.statements[0]!;
    expect(sqlText).toContain('queue_lock');
    expect(sqlText).toContain('claim_token');
    expect(sqlText).toContain("analysis->>'resultReadAttempt'");
    expect(sqlText).toContain('sha256');
    expect(sqlText).toContain("(analysis_status IS DISTINCT FROM 'pending'");
  });

  it('preserves active finding runs on skipped-already-in-progress outcomes', async () => {
    const fake = createFakeDb([[{ attempt_count: 0, finding_id: FINDING_ID }]]);

    await transitionPendingAnalysisClaim(fake.db, {
      queueWhere: sql`id = ${'queue-1'}::uuid`,
      queueSet: sql`queue_status = ${'completed'}`,
      targetQueueStatus: 'completed',
      preserveActiveAnalysisRun: true,
    });

    const sqlText = fake.statements[0]!;
    expect(sqlText).toContain('analysis_status = analysis_status');
    expect(sqlText).not.toContain("WHEN analysis_status = 'pending'");
  });

  it('restricts launch superseded cleanup to active finding projections', async () => {
    const fake = createFakeDb([[{ updated_count: 0 }]]);

    await expect(
      settleSupersededAnalysisAttempt(fake.db, {
        findingId: FINDING_ID,
        claimToken: 'attempt-1',
        requireSupersededReason: true,
      })
    ).resolves.toEqual({ updated: false });

    const sqlText = fake.statements[0]!;
    expect(sqlText).toContain("analysis_status IN ('pending', 'running')");
  });

  it('settles superseded attempts and clears finding state in one queue-first statement', async () => {
    const fake = createFakeDb([[{ updated_count: 1 }]]);

    await expect(
      settleSupersededAnalysisAttempt(fake.db, {
        findingId: FINDING_ID,
        claimToken: 'attempt-1',
      })
    ).resolves.toEqual({ updated: true });

    const sqlText = fake.statements[0]!;
    expect(sqlText).toContain('UPDATE security_analysis_queue');
    expect(sqlText).toContain('UPDATE security_findings');
    expect(sqlText).toContain("queue_status = 'completed'");
    expect(sqlText).toContain("failure_code = 'SKIPPED_NO_LONGER_ELIGIBLE'");
    expect(sqlText).toContain('analysis_status = NULL');
    expect(sqlText.indexOf('UPDATE security_analysis_queue')).toBeLessThan(
      sqlText.indexOf('UPDATE security_findings')
    );
  });
});
