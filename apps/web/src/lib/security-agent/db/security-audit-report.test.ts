import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { kilocode_users, security_audit_log, security_findings } from '@kilocode/db/schema';
import { SecurityAuditLogAction, SecurityAuditLogActorType } from '@kilocode/db/schema-types';
import { inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import {
  assertSecurityAgentAuditReportSerializedByteBudget,
  buildSecurityAgentAuditReportFromRows,
  buildSecurityAgentAuditReportSummaryFromFindingRows,
  defaultSecurityAgentAuditReportInput,
  getSecurityAgentAuditReport,
  getSecurityAgentAuditReportFindingEvents,
  getSecurityAgentAuditReportSummary,
  normalizeSecurityAgentAuditReportPeriod,
  SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS,
  SECURITY_AGENT_AUDIT_REPORT_MAX_SERIALIZED_BYTES,
  SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE,
  securityAgentAuditReportSerializedByteLength,
  securityAgentAuditReportEventCountBucket,
  SecurityAgentAuditReportQueryError,
  type SecurityAgentAuditReport,
  withSecurityAgentAuditReportTimeout,
} from './security-audit-report';

type AuditReportRow = Parameters<typeof buildSecurityAgentAuditReportFromRows>[0]['rows'][number];

const period = normalizeSecurityAgentAuditReportPeriod(
  { startDate: '2026-06-01', endDate: '2026-06-12' },
  new Date('2026-06-12T15:00:00.000Z')
);
const integrationOwnerIds: string[] = [];

async function createIntegrationOwner() {
  const user = await insertTestUser();
  integrationOwnerIds.push(user.id);
  return {
    type: 'user' as const,
    id: user.id,
    displayName: user.google_user_name ?? 'Test User',
  };
}

function dateOnly(value: string): string {
  return value.slice(0, 10);
}

function findingSnapshot(findingId: string): Record<string, unknown> {
  return {
    finding_id: findingId,
    source: 'dependabot',
    source_id: '42',
    repo_full_name: 'kilo/snapshot-report-test',
    title: 'Snapshot report pagination test',
    severity: 'high',
    status: 'open',
  };
}

type ReportQueryRunner = {
  query: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
};

async function waitForAuditReportReadBlockedBy(
  monitor: ReportQueryRunner,
  lockingPid: number
): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await monitor.query(
      `SELECT pid
        FROM pg_locks
        WHERE relation = 'security_audit_log'::regclass
          AND NOT granted
          AND $1::integer = ANY(pg_blocking_pids(pid))
        LIMIT 1`,
      [lockingPid]
    );
    const pid = result.rows[0]?.pid;
    if (typeof pid === 'number') return pid;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Audit report read did not block on expected table lock');
}

/**
 * Polls `pg_stat_activity` on a connection of its own, so the backend under observation is
 * never the one running the observation.
 */
async function waitForBackendIdle(
  monitor: ReportQueryRunner,
  pid: number
): Promise<{ state: string; xactOpen: boolean }> {
  const deadline = Date.now() + 5_000;
  let last: { state: string; xactOpen: boolean } = { state: 'missing', xactOpen: false };
  while (Date.now() < deadline) {
    const result = await monitor.query(
      `SELECT state, xact_start IS NOT NULL AS xact_open
        FROM pg_stat_activity
        WHERE pid = $1`,
      [pid]
    );
    const activity = result.rows[0];
    last = activity
      ? {
          state: typeof activity.state === 'string' ? activity.state : 'unknown',
          xactOpen: activity.xact_open === true,
        }
      : { state: 'missing', xactOpen: false };
    if (last.state === 'idle' && !last.xactOpen) return last;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return last;
}

afterEach(async () => {
  if (integrationOwnerIds.length === 0) return;
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, integrationOwnerIds));
  integrationOwnerIds.length = 0;
});

function row(overrides: Partial<AuditReportRow>): AuditReportRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    action: SecurityAuditLogAction.FindingCreated,
    actor_id: null,
    actor_name: null,
    actor_type: SecurityAuditLogActorType.System,
    before_state: null,
    after_state: null,
    metadata: null,
    created_at: '2026-06-01T10:00:00.000Z',
    finding_id: '11111111-1111-4111-8111-111111111111',
    resource_type: 'security_finding',
    resource_id: '11111111-1111-4111-8111-111111111111',
    occurred_at: '2026-06-01T10:00:00.000Z',
    source_occurred_at: null,
    finding_snapshot: {
      finding_id: '11111111-1111-4111-8111-111111111111',
      source: 'dependabot',
      source_id: '42',
      repo_full_name: 'kilo/repo',
      title: 'Prototype Pollution in lodash',
      severity: 'high',
      status: 'open',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      first_detected_at: '2026-06-01T08:00:00.000Z',
      sla_due_at: '2026-06-08T08:00:00.000Z',
    },
    effective_at: '2026-06-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('defaultSecurityAgentAuditReportInput', () => {
  it('defaults to 90 UTC calendar days ending on the current day', () => {
    expect(defaultSecurityAgentAuditReportInput(new Date('2026-06-16T21:08:07+02:00'))).toEqual({
      startDate: '2026-03-19',
      endDate: '2026-06-16',
    });
  });
});

describe('normalizeSecurityAgentAuditReportPeriod', () => {
  it('uses inclusive UTC end date and exclusive next-day boundary', () => {
    const normalized = normalizeSecurityAgentAuditReportPeriod(
      { startDate: '2026-06-12', endDate: '2026-06-12' },
      new Date('2026-06-12T15:00:00.000Z')
    );

    expect(normalized).toEqual({
      start: '2026-06-12T00:00:00.000Z',
      endExclusive: '2026-06-13T00:00:00.000Z',
      displayEnd: '2026-06-12',
      timeZone: 'UTC',
    });
  });

  it('accepts a range of exactly 90 inclusive UTC calendar days', () => {
    const normalized = normalizeSecurityAgentAuditReportPeriod(
      { startDate: '2026-03-15', endDate: '2026-06-12' },
      new Date('2026-06-12T15:00:00.000Z')
    );

    expect(normalized.start).toBe('2026-03-15T00:00:00.000Z');
    expect(normalized.endExclusive).toBe('2026-06-13T00:00:00.000Z');
  });

  it('rejects reversed, future, invalid, and over-limit ranges', () => {
    const now = new Date('2026-06-12T15:00:00.000Z');

    expect(() =>
      normalizeSecurityAgentAuditReportPeriod(
        { startDate: '2026-06-12', endDate: '2026-06-11' },
        now
      )
    ).toThrow('start date');
    expect(() =>
      normalizeSecurityAgentAuditReportPeriod(
        { startDate: '2026-06-12', endDate: '2026-06-13' },
        now
      )
    ).toThrow('future');
    expect(() =>
      normalizeSecurityAgentAuditReportPeriod(
        { startDate: '2026-02-30', endDate: '2026-03-01' },
        now
      )
    ).toThrow('valid UTC calendar date');
    expect(() =>
      normalizeSecurityAgentAuditReportPeriod(
        { startDate: '2026-03-14', endDate: '2026-06-12' },
        now
      )
    ).toThrow('90 inclusive');
  });
});

describe('getSecurityAgentAuditReport', () => {
  it('uses one scan pass and one combined finding-context query for an exact page-size multiple', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const eventIds = Array.from({ length: SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE }, () =>
      randomUUID()
    );

    await db.insert(security_audit_log).values(
      eventIds.map(id => ({
        id,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: occurredAt,
        finding_snapshot: findingSnapshot(findingId),
      }))
    );

    const querySpy = jest.spyOn(Client.prototype, 'query');
    let report: SecurityAgentAuditReport | undefined;
    let statements: string[] = [];
    try {
      report = await getSecurityAgentAuditReport({
        owner,
        input: { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) },
        isRequestingUserKiloAdmin: false,
      });
      statements = querySpy.mock.calls.map((call: unknown[]) => {
        const first = call[0];
        if (typeof first === 'string') return first;
        if (first && typeof first === 'object' && 'text' in first) {
          const text = (first as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      });
    } finally {
      querySpy.mockRestore();
    }
    if (!report) throw new Error('Audit report was not produced');
    const selects = statements.filter(statement => /^\s*(select|with)\b/i.test(statement));
    const setLocalStatements = statements.filter(statement =>
      /^\s*set\s+local\s+statement_timeout\b/i.test(statement)
    );

    expect(report.summary.activityCount).toBe(SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE);
    expect(selects).toHaveLength(3);
    expect(setLocalStatements).toHaveLength(1);
    expect(selects.some(statement => /\bcount\s*\(/i.test(statement))).toBe(false);
    expect(
      selects.filter(
        statement =>
          /security_audit_log/i.test(statement) &&
          /order by/i.test(statement) &&
          !/full outer join/i.test(statement)
      )
    ).toHaveLength(1);
    const findingContextStatements = selects.filter(statement =>
      /full outer join/i.test(statement)
    );
    expect(findingContextStatements).toHaveLength(1);
    const findingContextSql = findingContextStatements[0] ?? '';
    expect(findingContextSql.match(/=\s*ANY\(\$\d+::uuid\[\]\)/gi) ?? []).toHaveLength(2);
    expect(findingContextSql.match(/=\s*ANY\(\$\d+::text\[\]\)/gi) ?? []).toHaveLength(1);
  }, 20_000);

  it('enforces the event budget at the limit and rejects one event over it', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const eventIds = Array.from({ length: SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS + 1 }, () =>
      randomUUID()
    );
    const input = { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) };

    for (let offset = 0; offset < SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS; offset += 500) {
      const chunk = eventIds.slice(
        offset,
        Math.min(offset + 500, SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS)
      );
      await db.insert(security_audit_log).values(
        chunk.map(id => ({
          id,
          owned_by_user_id: owner.id,
          actor_type: SecurityAuditLogActorType.System,
          action: SecurityAuditLogAction.FindingCreated,
          resource_type: 'security_finding',
          resource_id: findingId,
          finding_id: findingId,
          occurred_at: occurredAt,
          finding_snapshot: findingSnapshot(findingId),
        }))
      );
    }

    const atLimitReport = await getSecurityAgentAuditReport({
      owner,
      input,
      isRequestingUserKiloAdmin: false,
    });
    expect(atLimitReport.summary.activityCount).toBe(SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS);

    await db.insert(security_audit_log).values({
      id: eventIds[SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS],
      owned_by_user_id: owner.id,
      actor_type: SecurityAuditLogActorType.System,
      action: SecurityAuditLogAction.FindingCreated,
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      occurred_at: occurredAt,
      finding_snapshot: findingSnapshot(findingId),
    });

    await expect(
      getSecurityAgentAuditReport({
        owner,
        input,
        isRequestingUserKiloAdmin: false,
      })
    ).rejects.toMatchObject({
      name: 'SecurityAgentAuditReportQueryError',
      stage: 'budget',
    });
  }, 60_000);

  it('combines current finding metadata with deleted findings that have no current row', async () => {
    const owner = await createIntegrationOwner();
    const currentFindingId = randomUUID();
    const deletedFindingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const deletedAt = new Date().toISOString();

    await db.insert(security_findings).values({
      id: currentFindingId,
      owned_by_user_id: owner.id,
      repo_full_name: 'kilo/current-finding-test',
      source: 'dependabot',
      source_id: `current-${randomUUID()}`,
      severity: 'medium',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      title: 'Current finding title',
      status: 'open',
      cwe_ids: ['improper-neutralization'],
      cvss_score: '7.5',
      first_detected_at: occurredAt,
    });
    await db.insert(security_audit_log).values([
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: currentFindingId,
        finding_id: currentFindingId,
        occurred_at: occurredAt,
        finding_snapshot: null,
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: deletedFindingId,
        finding_id: deletedFindingId,
        occurred_at: occurredAt,
        finding_snapshot: findingSnapshot(deletedFindingId),
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingDeleted,
        resource_type: 'security_finding',
        resource_id: deletedFindingId,
        finding_id: deletedFindingId,
        occurred_at: deletedAt,
        finding_snapshot: findingSnapshot(deletedFindingId),
      },
    ]);

    const report = await getSecurityAgentAuditReport({
      owner,
      input: { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) },
      isRequestingUserKiloAdmin: false,
    });
    const currentFinding = report.findings.find(finding => finding.findingId === currentFindingId);
    const deletedFinding = report.findings.find(finding => finding.findingId === deletedFindingId);

    expect(currentFinding).toMatchObject({
      source: 'dependabot',
      repository: 'kilo/current-finding-test',
      title: 'Current finding title',
      severity: 'medium',
      status: 'open',
      packageName: 'lodash',
      packageEcosystem: 'npm',
      cweIds: ['improper-neutralization'],
      cvssScore: '7.5',
      firstDetectedAt: occurredAt,
      deleted: false,
    });
    expect(deletedFinding).toMatchObject({
      deleted: true,
      title: 'Snapshot report pagination test',
    });
  }, 20_000);

  it('scans more than one page of same-timestamp events without gaps or duplicates', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const eventIds = Array.from({ length: SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE + 1 }, () =>
      randomUUID()
    );

    await db.insert(security_audit_log).values(
      eventIds.map(id => ({
        id,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: occurredAt,
        finding_snapshot: findingSnapshot(findingId),
      }))
    );

    const querySpy = jest.spyOn(Client.prototype, 'query');
    let report: SecurityAgentAuditReport | undefined;
    let statements: string[] = [];
    try {
      report = await getSecurityAgentAuditReport({
        owner,
        input: { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) },
        isRequestingUserKiloAdmin: false,
      });
      statements = querySpy.mock.calls.map((call: unknown[]) => {
        const first = call[0];
        if (typeof first === 'string') return first;
        if (first && typeof first === 'object' && 'text' in first) {
          const text = (first as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      });
    } finally {
      querySpy.mockRestore();
    }
    if (!report) throw new Error('Audit report was not produced');
    const scannedEventIds = report.findings.flatMap(finding =>
      finding.events.map(event => event.id)
    );
    const orderedAuditScans = statements.filter(
      statement =>
        /^\s*(select|with)\b/i.test(statement) &&
        /security_audit_log/i.test(statement) &&
        /order by/i.test(statement) &&
        !/full outer join/i.test(statement)
    );
    const setLocalStatements = statements.filter(statement =>
      /^\s*set\s+local\s+statement_timeout\b/i.test(statement)
    );

    expect(report.summary.activityCount).toBe(SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE + 1);
    expect(scannedEventIds).toEqual([...eventIds].sort());
    expect(new Set(scannedEventIds).size).toBe(SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE + 1);
    expect(orderedAuditScans).toHaveLength(1);
    expect(orderedAuditScans[0]).toMatch(/\blimit\s+\$?\d+/i);
    expect(statements.some(statement => /\bcount\s*\(/i.test(statement))).toBe(false);
    expect(setLocalStatements).toHaveLength(1);
  }, 20_000);

  it('uses latest recorded state through cutoff without adding out-of-period events', async () => {
    const owner = await createIntegrationOwner();
    const fixedFindingId = randomUUID();
    const deletedFindingId = randomUUID();
    const nullSnapshotDeletedFindingId = randomUUID();
    const fixedInitialEventId = randomUUID();
    const deletedInitialEventId = randomUUID();
    const nullSnapshotDeletedInitialEventId = randomUUID();
    const fixedEventId = randomUUID();
    const deletedEventId = randomUUID();
    const nullSnapshotDeletedEventId = randomUUID();
    const inPeriodAt = new Date();
    inPeriodAt.setUTCDate(inPeriodAt.getUTCDate() - 2);
    inPeriodAt.setUTCHours(10, 0, 0, 0);
    const afterPeriodAt = new Date(inPeriodAt);
    afterPeriodAt.setUTCDate(afterPeriodAt.getUTCDate() + 1);
    const deadline = new Date(afterPeriodAt.getTime() + 60 * 60 * 1000).toISOString();

    await db.insert(security_audit_log).values([
      {
        id: fixedInitialEventId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: fixedFindingId,
        finding_id: fixedFindingId,
        occurred_at: inPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(fixedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: deletedInitialEventId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: deletedFindingId,
        finding_id: deletedFindingId,
        occurred_at: inPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(deletedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: nullSnapshotDeletedInitialEventId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: nullSnapshotDeletedFindingId,
        finding_id: nullSnapshotDeletedFindingId,
        occurred_at: inPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(nullSnapshotDeletedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: fixedEventId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: fixedFindingId,
        finding_id: fixedFindingId,
        occurred_at: afterPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(fixedFindingId),
          status: 'fixed',
          fixed_at: afterPeriodAt.toISOString(),
          sla_due_at: deadline,
        },
      },
      {
        id: deletedEventId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingDeleted,
        resource_type: 'security_finding',
        resource_id: deletedFindingId,
        finding_id: deletedFindingId,
        occurred_at: afterPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(deletedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: nullSnapshotDeletedEventId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingDeleted,
        resource_type: 'security_finding',
        resource_id: nullSnapshotDeletedFindingId,
        finding_id: nullSnapshotDeletedFindingId,
        occurred_at: afterPeriodAt.toISOString(),
        finding_snapshot: null,
      },
    ]);

    const report = await getSecurityAgentAuditReport({
      owner,
      input: {
        startDate: dateOnly(inPeriodAt.toISOString()),
        endDate: dateOnly(inPeriodAt.toISOString()),
      },
      isRequestingUserKiloAdmin: false,
    });
    const fixedFinding = report.findings.find(finding => finding.findingId === fixedFindingId);
    const deletedFinding = report.findings.find(finding => finding.findingId === deletedFindingId);
    const nullSnapshotDeletedFinding = report.findings.find(
      finding => finding.findingId === nullSnapshotDeletedFindingId
    );

    expect(report.summary.activityCount).toBe(3);
    expect(fixedFinding).toMatchObject({
      status: 'fixed',
      deleted: false,
      sla: {
        status: 'terminal_met',
        deadline,
        terminalAt: afterPeriodAt.toISOString(),
      },
    });
    expect(fixedFinding?.events.map(event => event.id)).toEqual([fixedInitialEventId]);
    expect(deletedFinding).toMatchObject({
      status: 'open',
      deleted: true,
      sla: {
        status: 'unknown',
        deadline,
        reason: 'deleted_without_terminal_timestamp',
      },
    });
    expect(deletedFinding?.events.map(event => event.id)).toEqual([deletedInitialEventId]);
    expect(nullSnapshotDeletedFinding).toMatchObject({
      status: 'open',
      deleted: true,
      sla: {
        status: 'unknown',
        deadline,
        reason: 'deleted_without_terminal_timestamp',
      },
    });
    expect(nullSnapshotDeletedFinding?.events.map(event => event.id)).toEqual([
      nullSnapshotDeletedInitialEventId,
    ]);
  });

  it('excludes an event committed after its snapshot and includes it in a fresh report', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const initialEventId = randomUUID();
    const lateEventId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const input = { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) };

    await db.insert(security_audit_log).values({
      id: initialEventId,
      owned_by_user_id: owner.id,
      actor_type: SecurityAuditLogActorType.System,
      action: SecurityAuditLogAction.FindingCreated,
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      occurred_at: occurredAt,
      finding_snapshot: findingSnapshot(findingId),
    });

    const lockClient = await pool.connect();
    let firstReportPromise: ReturnType<typeof getSecurityAgentAuditReport> | null = null;
    try {
      await lockClient.query('BEGIN');
      await lockClient.query('LOCK TABLE security_audit_log IN ACCESS EXCLUSIVE MODE');
      const pidResult = await lockClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const lockingPid = pidResult.rows[0]?.pid;
      if (lockingPid === undefined) throw new Error('Could not determine locking database process');

      await lockClient.query(
        `INSERT INTO security_audit_log (
          id,
          owned_by_user_id,
          actor_type,
          action,
          resource_type,
          resource_id,
          finding_id,
          occurred_at,
          finding_snapshot
        ) VALUES ($1, $2, $3, $4, 'security_finding', $5::text, $5::uuid, $6, $7::jsonb)`,
        [
          lateEventId,
          owner.id,
          SecurityAuditLogActorType.System,
          SecurityAuditLogAction.FindingCreated,
          findingId,
          occurredAt,
          JSON.stringify(findingSnapshot(findingId)),
        ]
      );

      firstReportPromise = getSecurityAgentAuditReport({
        owner,
        input,
        isRequestingUserKiloAdmin: false,
      });
      await waitForAuditReportReadBlockedBy(pool, lockingPid);
      await lockClient.query('COMMIT');

      const firstReport = await firstReportPromise;
      const freshReport = await getSecurityAgentAuditReport({
        owner,
        input,
        isRequestingUserKiloAdmin: false,
      });
      const firstEventIds = firstReport.findings.flatMap(finding =>
        finding.events.map(event => event.id)
      );
      const freshEventIds = freshReport.findings.flatMap(finding =>
        finding.events.map(event => event.id)
      );

      expect(firstEventIds).toEqual([initialEventId]);
      expect(freshEventIds).toEqual([initialEventId, lateEventId].sort());
    } finally {
      await lockClient.query('ROLLBACK').catch(() => undefined);
      lockClient.release();
      if (firstReportPromise) await firstReportPromise.catch(() => undefined);
    }
  }, 20_000);

  it('keeps stored evidence to the fields that an action records', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();

    await db.insert(security_audit_log).values({
      id: randomUUID(),
      owned_by_user_id: owner.id,
      actor_type: SecurityAuditLogActorType.System,
      action: SecurityAuditLogAction.RemediationPrOpened,
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      occurred_at: occurredAt,
      finding_snapshot: findingSnapshot(findingId),
      before_state: { remediation_status: { apiKey: 'a', attempt: 1 } },
      metadata: {
        origin: 'manual',
        pr_url: 'https://example.test/pr/41',
        validation_count: { private_key: 'b', pat: 'c', passphrase: 'd', key: 'e', attempt: 2 },
      },
      after_state: { remediation_status: 'opened', pr_number: 41 },
    });

    const report = await getSecurityAgentAuditReport({
      owner,
      input: { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) },
      isRequestingUserKiloAdmin: false,
    });

    expect(report.summary.activityCount).toBe(1);
    expect(report.findings[0].events[0].metadata).toEqual({
      origin: 'manual',
      pr_url: 'https://example.test/pr/41',
      validation_count: { attempt: 2 },
    });
    expect(report.findings[0].events[0].beforeState).toEqual({
      remediation_status: { attempt: 1 },
    });
    expect(report.findings[0].events[0].afterState).toEqual({
      remediation_status: 'opened',
      pr_number: 41,
    });
  }, 20_000);

  it.each([
    { label: 'query budget', timeoutMs: { requestMs: 20_000, queryMs: 300 }, budgetMs: 300 },
    {
      label: 'remaining request budget',
      timeoutMs: { requestMs: 2_000, queryMs: 60_000 },
      budgetMs: 1_500,
    },
  ])(
    'cancels the blocked report statement at the $label and leaves no running work',
    async ({ timeoutMs, budgetMs }) => {
      const owner = await createIntegrationOwner();
      const occurredAt = new Date(Date.now() - 1_000).toISOString();
      await db.insert(security_audit_log).values({
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: randomUUID(),
        occurred_at: occurredAt,
        finding_snapshot: findingSnapshot(randomUUID()),
      });

      const lockClient = await pool.connect();
      const monitor = await pool.connect();
      let reportPromise: Promise<SecurityAgentAuditReport> | null = null;
      try {
        await lockClient.query('BEGIN');
        await lockClient.query('LOCK TABLE security_audit_log IN ACCESS EXCLUSIVE MODE');
        const pidResult = await lockClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const lockingPid = pidResult.rows[0]?.pid;
        if (lockingPid === undefined) {
          throw new Error('Could not determine locking database process');
        }

        const startedAt = Date.now();
        reportPromise = getSecurityAgentAuditReport({
          owner,
          input: { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) },
          isRequestingUserKiloAdmin: false,
          timeouts: timeoutMs,
        });
        const blockedPid = await waitForAuditReportReadBlockedBy(monitor, lockingPid);

        // The stage proves the database cancelled the statement, not the client-side
        // backstop at the request deadline.
        await expect(reportPromise).rejects.toMatchObject({
          name: 'SecurityAgentAuditReportQueryError',
          stage: 'scan',
        });
        const elapsedMs = Date.now() - startedAt;
        expect(elapsedMs).toBeGreaterThanOrEqual(budgetMs - 150);
        expect(elapsedMs).toBeLessThan(budgetMs + 1_000);

        // The cancelled statement rolled the read-only transaction back, so the backend
        // holds no running statement or open transaction and is back in the pool.
        await expect(waitForBackendIdle(monitor, blockedPid)).resolves.toEqual({
          state: 'idle',
          xactOpen: false,
        });
      } finally {
        if (reportPromise) await reportPromise.catch(() => undefined);
        monitor.release();
        await lockClient.query('ROLLBACK').catch(() => undefined);
        lockClient.release();
      }
    },
    20_000
  );

  it('reports the request stage when the request budget is spent before a statement starts', async () => {
    const owner = await createIntegrationOwner();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();

    await expect(
      getSecurityAgentAuditReport({
        owner,
        input: { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) },
        isRequestingUserKiloAdmin: false,
        timeouts: { requestMs: 400, queryMs: 60_000 },
      })
    ).rejects.toMatchObject({
      name: 'SecurityAgentAuditReportQueryError',
      stage: 'request',
    });
  });
});

describe('getSecurityAgentAuditReportSummary', () => {
  function reportStatements(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls.map(call => {
      const first = call[0];
      if (typeof first === 'string') return first;
      if (first && typeof first === 'object' && 'text' in first) {
        const text = (first as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      }
      return '';
    });
  }

  it('aggregates per finding in SQL without transferring event payloads and includes cutoff state', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = '2026-06-12T15:00:00.000Z';
    const secondOccurredAt = '2026-06-12T15:00:01.000Z';
    const input = { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) };

    await db.insert(security_audit_log).values([
      {
        id: '00000000-0000-4000-8000-000000000001',
        owned_by_user_id: owner.id,
        actor_id: 'customer-user',
        actor_name: 'Customer User',
        actor_type: SecurityAuditLogActorType.CustomerUser,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: occurredAt,
        before_state: { status: 'open' },
        after_state: { status: 'open', severity: 'high' },
        metadata: { source_alert_number: 42 },
        finding_snapshot: findingSnapshot(findingId),
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: secondOccurredAt,
        finding_snapshot: { ...findingSnapshot(findingId), status: 'fixed' },
      },
    ]);

    const querySpy = jest.spyOn(Client.prototype, 'query');
    let summary: Awaited<ReturnType<typeof getSecurityAgentAuditReportSummary>> | undefined;
    let statements: string[] = [];
    try {
      summary = await getSecurityAgentAuditReportSummary({
        owner,
        input,
        isRequestingUserKiloAdmin: false,
      });
      statements = reportStatements(querySpy);
    } finally {
      querySpy.mockRestore();
    }
    if (!summary) throw new Error('Audit report summary was not produced');

    expect(summary.findings).toHaveLength(1);
    expect(summary.findings[0]).toMatchObject({
      findingId,
      repository: 'kilo/snapshot-report-test',
      title: 'Snapshot report pagination test',
      severity: 'high',
      status: 'fixed',
    });
    expect(summary.findings[0]).not.toHaveProperty('events');
    expect(summary.summary).toEqual({
      findingCount: 1,
      activityCount: 2,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {
        [SecurityAuditLogAction.FindingCreated]: 1,
        [SecurityAuditLogAction.FindingStatusChange]: 1,
      },
    });
    expect(summary.totalFindingCount).toBe(1);
    expect(statements.some(statement => /cutoff_flags/i.test(statement))).toBe(true);
    expect(statements.some(statement => /jsonb_object_agg/i.test(statement))).toBe(true);
    expect(
      statements.some(statement => /latest_snapshots\.finding_snapshot\s*,/i.test(statement))
    ).toBe(false);
    const selects = statements.filter(statement => /^\s*(select|with)\b/i.test(statement));
    expect(selects).toHaveLength(3);
  }, 20_000);

  it('runs the historical cutoff query with a state filter', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const input = { startDate: dateOnly(occurredAt), endDate: dateOnly(occurredAt) };

    await db.insert(security_audit_log).values({
      id: randomUUID(),
      owned_by_user_id: owner.id,
      actor_type: SecurityAuditLogActorType.System,
      action: SecurityAuditLogAction.FindingCreated,
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      occurred_at: occurredAt,
      finding_snapshot: findingSnapshot(findingId),
    });

    const querySpy = jest.spyOn(Client.prototype, 'query');
    let statements: string[] = [];
    try {
      const summary = await getSecurityAgentAuditReportSummary({
        owner,
        input: { ...input, state: 'open' },
        isRequestingUserKiloAdmin: false,
      });
      statements = reportStatements(querySpy);
      expect(summary.findings.map(finding => finding.findingId)).toEqual([findingId]);
    } finally {
      querySpy.mockRestore();
    }
    expect(statements.filter(statement => /cutoff_flags/i.test(statement))).toHaveLength(1);
    expect(statements.filter(statement => /^\s*(select|with)\b/i.test(statement))).toHaveLength(3);
  }, 20_000);

  it('applies recorded cutoff state and legacy metadata to summary findings', async () => {
    const owner = await createIntegrationOwner();
    const fixedFindingId = randomUUID();
    const deletedFindingId = randomUUID();
    const legacyFindingId = randomUUID();
    const inPeriodAt = new Date();
    inPeriodAt.setUTCDate(inPeriodAt.getUTCDate() - 2);
    inPeriodAt.setUTCHours(10, 0, 0, 0);
    const afterPeriodAt = new Date(inPeriodAt);
    afterPeriodAt.setUTCDate(afterPeriodAt.getUTCDate() + 1);
    const deadline = new Date(afterPeriodAt.getTime() + 60 * 60 * 1000).toISOString();

    await db.insert(security_findings).values({
      id: legacyFindingId,
      owned_by_user_id: owner.id,
      repo_full_name: 'kilo/legacy-summary',
      source: 'dependabot',
      source_id: '84',
      severity: 'high',
      package_name: 'undici',
      package_ecosystem: 'npm',
      manifest_path: 'pnpm-lock.yaml',
      patched_version: '7.28.0',
      title: 'Legacy summary metadata',
      status: 'ignored',
      cwe_ids: ['injection'],
      cvss_score: '7.5',
      first_detected_at: inPeriodAt.toISOString(),
    });
    await db.insert(security_audit_log).values([
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: fixedFindingId,
        finding_id: fixedFindingId,
        occurred_at: inPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(fixedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: deletedFindingId,
        finding_id: deletedFindingId,
        occurred_at: inPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(deletedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: fixedFindingId,
        finding_id: fixedFindingId,
        occurred_at: afterPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(fixedFindingId),
          status: 'fixed',
          fixed_at: afterPeriodAt.toISOString(),
          sla_due_at: deadline,
        },
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingDeleted,
        resource_type: 'security_finding',
        resource_id: deletedFindingId,
        finding_id: deletedFindingId,
        occurred_at: afterPeriodAt.toISOString(),
        finding_snapshot: {
          ...findingSnapshot(deletedFindingId),
          fixed_at: null,
          sla_due_at: deadline,
        },
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: legacyFindingId,
        finding_id: null,
        occurred_at: null,
        created_at: inPeriodAt.toISOString(),
        finding_snapshot: null,
      },
    ]);

    const input = {
      startDate: dateOnly(inPeriodAt.toISOString()),
      endDate: dateOnly(inPeriodAt.toISOString()),
    };
    const summary = await getSecurityAgentAuditReportSummary({
      owner,
      input,
      isRequestingUserKiloAdmin: false,
    });
    const fixedSummary = summary.findings.find(finding => finding.findingId === fixedFindingId);
    const deletedSummary = summary.findings.find(finding => finding.findingId === deletedFindingId);
    const legacySummary = summary.findings.find(finding => finding.findingId === legacyFindingId);

    expect(fixedSummary).toMatchObject({
      status: 'fixed',
      deleted: false,
      sla: {
        status: 'terminal_met',
        deadline,
        terminalAt: afterPeriodAt.toISOString(),
      },
    });
    expect(deletedSummary).toMatchObject({
      status: 'open',
      deleted: true,
      sla: {
        status: 'unknown',
        deadline,
        reason: 'deleted_without_terminal_timestamp',
      },
    });
    expect(legacySummary).toMatchObject({
      source: 'dependabot',
      sourceId: '84',
      repository: 'kilo/legacy-summary',
      title: 'Legacy summary metadata',
      severity: 'high',
      status: 'ignored',
      packageName: 'undici',
      packageEcosystem: 'npm',
      manifestPath: 'pnpm-lock.yaml',
      patchedVersion: '7.28.0',
      cweIds: ['injection'],
      cvssScore: '7.5',
      firstDetectedAt: inPeriodAt.toISOString(),
      hasLegacySupplementalActivity: true,
    });

    const ignoredSummary = await getSecurityAgentAuditReportSummary({
      owner,
      input: { ...input, state: 'ignored' },
      isRequestingUserKiloAdmin: false,
    });
    expect(ignoredSummary.findings.map(finding => finding.findingId)).toEqual([legacyFindingId]);
  }, 20_000);

  it('builds filtered summaries from finding rows while preserving totals and metadata', () => {
    const summary = buildSecurityAgentAuditReportSummaryFromFindingRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      filters: { severity: 'high', repoFullName: 'kilo/web' },
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      findingRows: [
        {
          finding_id: '00000000-0000-4000-8000-000000000011',
          activity_count: 2,
          first_effective_at: '2026-06-01T10:00:00.000Z',
          in_period_deleted: false,
          has_legacy_supplemental: false,
          by_action: { 'security.finding.created': 1, 'security.finding.dismissed': 1 },
          source: 'dependabot',
          source_id: '42',
          repo_full_name: 'kilo/web',
          title: 'Matching finding',
          severity: 'high',
          status: 'ignored',
          package_name: null,
          package_ecosystem: null,
          manifest_path: null,
          patched_version: null,
          ghsa_id: null,
          cve_id: null,
          cwe_ids: [],
          cvss_score: null,
          dependabot_html_url: null,
          first_detected_at: '2026-06-01T08:00:00.000Z',
          canonical_finding_id: null,
          sla_due_at: null,
          fixed_at: null,
        },
        {
          finding_id: '00000000-0000-4000-8000-000000000012',
          activity_count: 1,
          first_effective_at: '2026-06-02T10:00:00.000Z',
          in_period_deleted: false,
          has_legacy_supplemental: false,
          by_action: { 'security.finding.created': 1 },
          source: 'dependabot',
          source_id: '43',
          repo_full_name: 'kilo/api',
          title: 'Other finding',
          severity: 'low',
          status: 'open',
          package_name: null,
          package_ecosystem: null,
          manifest_path: null,
          patched_version: null,
          ghsa_id: null,
          cve_id: null,
          cwe_ids: [],
          cvss_score: null,
          dependabot_html_url: null,
          first_detected_at: null,
          canonical_finding_id: null,
          sla_due_at: null,
          fixed_at: null,
        },
      ],
    });

    expect(summary.findings.map(finding => finding.findingId)).toEqual([
      '00000000-0000-4000-8000-000000000011',
    ]);
    expect(summary.summary).toEqual({
      findingCount: 1,
      activityCount: 2,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {
        'security.finding.created': 1,
        'security.finding.dismissed': 1,
      },
    });
    expect(summary.totalFindingCount).toBe(2);
    expect(summary.availableRepositories).toEqual(['kilo/api', 'kilo/web']);
  });

  it('backfills legacy timeline evidence and falls back when a cutoff snapshot is missing', () => {
    const findingId = '00000000-0000-4000-8000-000000000013';
    const summary = buildSecurityAgentAuditReportSummaryFromFindingRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      findingRows: [
        {
          finding_id: findingId,
          activity_count: 1,
          first_effective_at: '2026-06-02T10:00:00.000Z',
          in_period_deleted: false,
          has_legacy_supplemental: false,
          by_action: { 'security.finding.created': 1 },
          source: 'dependabot',
          source_id: '42',
          repo_full_name: 'kilo/web',
          title: 'Sparse legacy finding',
          severity: 'high',
          status: 'open',
          package_name: null,
          package_ecosystem: null,
          manifest_path: null,
          patched_version: null,
          ghsa_id: null,
          cve_id: null,
          cwe_ids: [],
          cvss_score: null,
          dependabot_html_url: null,
          first_detected_at: '2026-06-01T08:00:00.000Z',
          canonical_finding_id: null,
          sla_due_at: '2026-06-08T08:00:00.000Z',
          fixed_at: null,
        },
      ],
      cutoffRows: [
        {
          finding_id: findingId,
          deleted: false,
          has_cutoff_snapshot: false,
          status: null,
          canonical_finding_id: null,
          sla_due_at: null,
          fixed_at: null,
        },
      ],
    });

    expect(summary.findings[0]).toMatchObject({
      status: 'open',
      firstDetectedAt: '2026-06-01T08:00:00.000Z',
      sla: {
        status: 'open_past_deadline',
        deadline: '2026-06-08T08:00:00.000Z',
        terminalAt: null,
      },
    });
  });

  it('backfills summary timeline evidence from earlier snapshots when the latest is sparse', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const earlierDetection = '2026-05-20T08:00:00.000Z';
    const slaDeadline = '2026-06-20T08:00:00.000Z';
    const input = { startDate: '2026-06-01', endDate: '2026-06-12' };

    await db.insert(security_audit_log).values([
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: '2026-06-02T10:00:00.000Z',
        finding_snapshot: {
          ...findingSnapshot(findingId),
          first_detected_at: earlierDetection,
          sla_due_at: slaDeadline,
        },
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: '2026-06-03T10:00:00.000Z',
        finding_snapshot: {
          ...findingSnapshot(findingId),
          status: 'open',
        },
      },
    ]);

    const summary = await getSecurityAgentAuditReportSummary({
      owner,
      input,
      isRequestingUserKiloAdmin: false,
    });

    expect(summary.findings[0]).toMatchObject({
      findingId,
      status: 'open',
      firstDetectedAt: earlierDetection,
      sla: {
        status: 'unknown',
        deadline: null,
        reason: 'missing_recorded_deadline',
      },
    });
  }, 20_000);

  it('keeps an existing sparse cutoff snapshot authoritative over in-period state', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const deadline = '2026-06-08T08:00:00.000Z';
    const input = { startDate: '2026-06-02', endDate: '2026-06-02' };

    await db.insert(security_audit_log).values([
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: '2026-06-02T10:00:00.000Z',
        finding_snapshot: {
          ...findingSnapshot(findingId),
          status: 'open',
          sla_due_at: deadline,
        },
      },
      {
        id: randomUUID(),
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: '2026-06-03T10:00:00.000Z',
        finding_snapshot: {
          ...findingSnapshot(findingId),
          status: 'open',
        },
      },
    ]);

    const summary = await getSecurityAgentAuditReportSummary({
      owner,
      input,
      isRequestingUserKiloAdmin: false,
    });

    expect(summary.findings[0]).toMatchObject({
      findingId,
      status: 'open',
      sla: {
        status: 'unknown',
        deadline: null,
        reason: 'missing_recorded_deadline',
      },
    });
  }, 20_000);

  it('preserves recorded snapshot nulls instead of coalescing current finding fields', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = '2026-06-02T10:00:00.000Z';
    const input = { startDate: '2026-06-02', endDate: '2026-06-02' };

    await db.insert(security_findings).values({
      id: findingId,
      owned_by_user_id: owner.id,
      repo_full_name: 'kilo/current-repo',
      source: 'dependabot',
      source_id: '99',
      severity: 'high',
      package_name: 'current-package',
      package_ecosystem: 'npm',
      title: 'Current title',
      status: 'open',
    });
    await db.insert(security_audit_log).values({
      id: randomUUID(),
      owned_by_user_id: owner.id,
      actor_type: SecurityAuditLogActorType.System,
      action: SecurityAuditLogAction.FindingCreated,
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      occurred_at: occurredAt,
      finding_snapshot: {
        title: 'Recorded title',
        repo_full_name: null,
        severity: null,
        status: null,
      },
    });

    const summary = await getSecurityAgentAuditReportSummary({
      owner,
      input,
      isRequestingUserKiloAdmin: false,
    });
    const report = await getSecurityAgentAuditReport({
      owner,
      input,
      isRequestingUserKiloAdmin: false,
    });
    const summaryFinding = summary.findings[0];
    const reportFinding = report.findings[0];

    expect(summaryFinding).toMatchObject({
      findingId,
      title: 'Recorded title',
      repository: null,
      severity: 'unknown',
      status: null,
      packageName: 'current-package',
    });
    expect(reportFinding).toMatchObject({
      findingId,
      title: 'Recorded title',
      repository: null,
      severity: 'unknown',
      status: null,
      packageName: 'current-package',
    });

    const filteredSummary = await getSecurityAgentAuditReportSummary({
      owner,
      input: { ...input, state: 'open' },
      isRequestingUserKiloAdmin: false,
    });
    const filteredReport = await getSecurityAgentAuditReport({
      owner,
      input: { ...input, state: 'open' },
      isRequestingUserKiloAdmin: false,
    });
    expect(filteredSummary.findings).toHaveLength(0);
    expect(filteredReport.findings).toHaveLength(0);
  }, 20_000);
});

describe('getSecurityAgentAuditReportFindingEvents', () => {
  it('rejects non-ISO and special timestamp inputs before querying', async () => {
    const owner = {
      type: 'organization' as const,
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Acme',
    };
    for (const badTimestamp of [
      'not-a-timestamp',
      '2026-06-12',
      'infinity',
      '2026-02-31T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '0000-01-01T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-01T24:00:00Z',
    ]) {
      await expect(
        getSecurityAgentAuditReportFindingEvents({
          owner,
          input: {
            findingId: '00000000-0000-4000-8000-000000000001',
            dataThrough: badTimestamp,
          },
          isRequestingUserKiloAdmin: false,
        })
      ).rejects.toThrow(ZodError);
      await expect(
        getSecurityAgentAuditReportFindingEvents({
          owner,
          input: {
            findingId: '00000000-0000-4000-8000-000000000001',
            cursor: {
              effectiveAt: badTimestamp,
              id: '00000000-0000-4000-8000-000000000001',
            },
          },
          isRequestingUserKiloAdmin: false,
        })
      ).rejects.toThrow(ZodError);
    }
  });

  it('keyset-paginates with microsecond cursor precision and no gaps or duplicates', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const baseSeconds = new Date(Date.now() - 2_000).toISOString().slice(0, 19);
    const baseMicros = `${baseSeconds}.000001Z`;
    const secondMicros = `${baseSeconds}.000002Z`;
    const occurredB = `${baseSeconds}.001000Z`;
    const input = {
      findingId,
      startDate: dateOnly(baseMicros),
      endDate: dateOnly(baseMicros),
      dataThrough: new Date(Date.now() + 60_000).toISOString(),
      limit: 2,
    };

    await db.insert(security_audit_log).values([
      {
        id: '00000000-0000-4000-8000-0000000000a1',
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: baseMicros,
        finding_snapshot: findingSnapshot(findingId),
        created_at: occurredB,
      },
      {
        id: '00000000-0000-4000-8000-0000000000a2',
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: secondMicros,
        finding_snapshot: findingSnapshot(findingId),
        created_at: occurredB,
      },
      {
        id: '00000000-0000-4000-8000-0000000000a3',
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: secondMicros,
        finding_snapshot: findingSnapshot(findingId),
        created_at: occurredB,
      },
      {
        id: '00000000-0000-4000-8000-0000000000a4',
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingStatusChange,
        resource_type: 'security_finding',
        resource_id: findingId,
        occurred_at: occurredB,
        finding_snapshot: findingSnapshot(findingId),
        created_at: occurredB,
      },
    ]);

    const querySpy = jest.spyOn(Client.prototype, 'query');
    let firstPage: Awaited<ReturnType<typeof getSecurityAgentAuditReportFindingEvents>> | undefined;
    let secondPage:
      | Awaited<ReturnType<typeof getSecurityAgentAuditReportFindingEvents>>
      | undefined;
    let statements: string[] = [];
    try {
      firstPage = await getSecurityAgentAuditReportFindingEvents({
        owner,
        input,
        isRequestingUserKiloAdmin: false,
      });
      if (!firstPage.nextCursor) throw new Error('Expected a next cursor');
      secondPage = await getSecurityAgentAuditReportFindingEvents({
        owner,
        input: { ...input, cursor: firstPage.nextCursor },
        isRequestingUserKiloAdmin: false,
      });
      statements = querySpy.mock.calls.map((call: unknown[]) => {
        const first = call[0];
        if (typeof first === 'string') return first;
        if (first && typeof first === 'object' && 'text' in first) {
          const text = (first as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      });
    } finally {
      querySpy.mockRestore();
    }
    if (!firstPage || !secondPage) {
      throw new Error('Finding event pages were not produced');
    }

    expect(firstPage.events.map(event => event.id)).toEqual([
      '00000000-0000-4000-8000-0000000000a1',
      '00000000-0000-4000-8000-0000000000a2',
    ]);
    expect(firstPage.nextCursor).toEqual({
      effectiveAt: secondMicros,
      id: '00000000-0000-4000-8000-0000000000a2',
    });
    expect(firstPage.nextCursor?.effectiveAt).toMatch(/\.\d{6}Z$/);
    expect(secondPage.events.map(event => event.id)).toEqual([
      '00000000-0000-4000-8000-0000000000a3',
      '00000000-0000-4000-8000-0000000000a4',
    ]);
    expect(secondPage.nextCursor).toBeNull();
    const allIds = [
      ...firstPage.events.map(event => event.id),
      ...secondPage.events.map(event => event.id),
    ];
    expect(new Set(allIds).size).toBe(4);
    expect(statements.some(statement => /finding_snapshot/i.test(statement))).toBe(false);
    expect(
      statements.some(statement => />\s*\(\$\d+::timestamptz,\s*\$\d+::uuid\)/i.test(statement))
    ).toBe(true);
    expect(statements.some(statement => /to_char\(/i.test(statement))).toBe(true);
  }, 20_000);

  it('includes legacy resource rows and excludes rows created after a pinned dataThrough', async () => {
    const owner = await createIntegrationOwner();
    const findingId = randomUUID();
    const occurredAt = new Date(Date.now() - 1_000).toISOString();
    const dataThrough = new Date().toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    const legacyId = randomUUID();
    const futureId = randomUUID();

    await db.insert(security_audit_log).values([
      {
        id: legacyId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: null,
        occurred_at: null,
        created_at: occurredAt,
        finding_snapshot: null,
      },
      {
        id: futureId,
        owned_by_user_id: owner.id,
        actor_type: SecurityAuditLogActorType.System,
        action: SecurityAuditLogAction.FindingCreated,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: occurredAt,
        created_at: future,
        finding_snapshot: findingSnapshot(findingId),
      },
    ]);

    const page = await getSecurityAgentAuditReportFindingEvents({
      owner,
      input: {
        findingId,
        startDate: dateOnly(occurredAt),
        endDate: dateOnly(occurredAt),
        dataThrough,
      },
      isRequestingUserKiloAdmin: false,
    });

    expect(page.events.map(event => event.id)).toEqual([legacyId]);
    expect(page.events[0]?.legacySupplemental).toBe(true);
    expect(page.nextCursor).toBeNull();
  }, 20_000);
});

describe('buildSecurityAgentAuditReportFromRows', () => {
  it('builds an empty report when no reportable activity exists', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [],
    });

    expect(report.summary).toEqual({
      findingCount: 0,
      activityCount: 0,
      bySeverity: {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
      },
      byAction: {},
    });
    expect(report.findings).toEqual([]);
  });

  it('filters findings server-side while preserving period totals and complete timelines', () => {
    const matchingFindingId = '00000000-0000-4000-8000-000000000011';
    const otherFindingId = '00000000-0000-4000-8000-000000000012';
    const thirdFindingId = '00000000-0000-4000-8000-000000000013';
    const severityMismatchFindingId = '00000000-0000-4000-8000-000000000014';
    const repositoryMismatchFindingId = '00000000-0000-4000-8000-000000000015';
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      filters: { severity: 'high', state: 'ignored', repoFullName: 'kilo/web' },
      rows: [
        row({
          id: '00000000-0000-4000-8000-000000000003',
          finding_id: matchingFindingId,
          resource_id: matchingFindingId,
          action: SecurityAuditLogAction.FindingDismissed,
          occurred_at: '2026-06-03T10:00:00.000Z',
          effective_at: '2026-06-03T10:00:00.000Z',
          finding_snapshot: {
            finding_id: matchingFindingId,
            source: 'dependabot',
            source_id: '42',
            repo_full_name: 'kilo/web',
            title: 'Matching finding',
            severity: 'high',
            status: 'ignored',
          },
        }),
        row({
          id: '00000000-0000-4000-8000-000000000002',
          finding_id: matchingFindingId,
          resource_id: matchingFindingId,
          action: SecurityAuditLogAction.FindingCreated,
          occurred_at: '2026-06-01T10:00:00.000Z',
          effective_at: '2026-06-01T10:00:00.000Z',
          finding_snapshot: null,
        }),
        row({
          id: '00000000-0000-4000-8000-000000000004',
          finding_id: otherFindingId,
          resource_id: otherFindingId,
          occurred_at: '2026-06-02T10:00:00.000Z',
          effective_at: '2026-06-02T10:00:00.000Z',
          finding_snapshot: {
            finding_id: otherFindingId,
            source: 'dependabot',
            source_id: '43',
            repo_full_name: 'kilo/api',
            title: 'Low severity finding',
            severity: 'low',
            status: 'open',
          },
        }),
        row({
          id: '00000000-0000-4000-8000-000000000005',
          finding_id: thirdFindingId,
          resource_id: thirdFindingId,
          occurred_at: '2026-06-02T11:00:00.000Z',
          effective_at: '2026-06-02T11:00:00.000Z',
          finding_snapshot: {
            finding_id: thirdFindingId,
            source: 'dependabot',
            source_id: '44',
            repo_full_name: 'kilo/web',
            title: 'Open high severity finding',
            severity: 'high',
            status: 'open',
          },
        }),
        row({
          id: '00000000-0000-4000-8000-000000000006',
          finding_id: severityMismatchFindingId,
          resource_id: severityMismatchFindingId,
          occurred_at: '2026-06-02T12:00:00.000Z',
          effective_at: '2026-06-02T12:00:00.000Z',
          finding_snapshot: {
            finding_id: severityMismatchFindingId,
            source: 'dependabot',
            source_id: '45',
            repo_full_name: 'kilo/web',
            title: 'Dismissed low severity finding',
            severity: 'low',
            status: 'ignored',
          },
        }),
        row({
          id: '00000000-0000-4000-8000-000000000007',
          finding_id: repositoryMismatchFindingId,
          resource_id: repositoryMismatchFindingId,
          occurred_at: '2026-06-02T13:00:00.000Z',
          effective_at: '2026-06-02T13:00:00.000Z',
          finding_snapshot: {
            finding_id: repositoryMismatchFindingId,
            source: 'dependabot',
            source_id: '46',
            repo_full_name: 'kilo/api',
            title: 'Dismissed high severity finding',
            severity: 'high',
            status: 'ignored',
          },
        }),
      ],
    });

    expect(report.findings.map(finding => finding.findingId)).toEqual([matchingFindingId]);
    expect(report.findings[0]?.events.map(event => event.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ]);
    expect(report.summary).toEqual({
      findingCount: 1,
      activityCount: 2,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {
        'security.finding.created': 1,
        'security.finding.dismissed': 1,
      },
    });
    expect(report.totalFindingCount).toBe(5);
    expect(report.availableRepositories).toEqual(['kilo/api', 'kilo/web']);
  });

  it('matches deleted, superseded, and dismissed display states with precedence', () => {
    const deletedFindingId = '00000000-0000-4000-8000-000000000021';
    const supersededFindingId = '00000000-0000-4000-8000-000000000022';
    const dismissedFindingId = '00000000-0000-4000-8000-000000000023';
    const openFindingId = '00000000-0000-4000-8000-000000000025';
    const fixedFindingId = '00000000-0000-4000-8000-000000000026';
    const rows = [
      row({
        id: '00000000-0000-4000-8000-000000000001',
        finding_id: deletedFindingId,
        resource_id: deletedFindingId,
        finding_snapshot: {
          finding_id: deletedFindingId,
          repo_full_name: 'kilo/web',
          title: 'Deleted finding',
          severity: 'high',
          status: 'open',
        },
      }),
      row({
        id: '00000000-0000-4000-8000-000000000002',
        finding_id: supersededFindingId,
        resource_id: supersededFindingId,
        finding_snapshot: {
          finding_id: supersededFindingId,
          repo_full_name: 'kilo/web',
          title: 'Superseded finding',
          severity: 'high',
          status: 'ignored',
          canonical_finding_id: '00000000-0000-4000-8000-000000000024',
        },
      }),
      row({
        id: '00000000-0000-4000-8000-000000000003',
        finding_id: dismissedFindingId,
        resource_id: dismissedFindingId,
        finding_snapshot: {
          finding_id: dismissedFindingId,
          repo_full_name: 'kilo/web',
          title: 'Dismissed finding',
          severity: 'high',
          status: 'ignored',
        },
      }),
      row({
        id: '00000000-0000-4000-8000-000000000004',
        finding_id: openFindingId,
        resource_id: openFindingId,
        finding_snapshot: {
          finding_id: openFindingId,
          repo_full_name: 'kilo/web',
          title: 'Open finding',
          severity: 'high',
          status: 'open',
        },
      }),
      row({
        id: '00000000-0000-4000-8000-000000000005',
        finding_id: fixedFindingId,
        resource_id: fixedFindingId,
        finding_snapshot: {
          finding_id: fixedFindingId,
          repo_full_name: 'kilo/web',
          title: 'Fixed finding',
          severity: 'high',
          status: 'fixed',
        },
      }),
    ];
    const baseParams = {
      owner: {
        type: 'organization' as const,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows,
      cutoffStates: [
        {
          findingId: deletedFindingId,
          snapshot: {
            repo_full_name: 'kilo/web',
            title: 'Deleted finding',
            severity: 'high',
            status: 'open',
          },
          deleted: true,
        },
      ],
    };

    const findIds = (
      state: 'deleted' | 'superseded' | 'ignored' | 'dismissed' | 'open' | 'fixed' | 'closed'
    ) =>
      buildSecurityAgentAuditReportFromRows({ ...baseParams, filters: { state } }).findings.map(
        finding => finding.findingId
      );

    expect(findIds('deleted')).toEqual([deletedFindingId]);
    expect(findIds('superseded')).toEqual([supersededFindingId]);
    expect(findIds('ignored')).toEqual([dismissedFindingId]);
    expect(findIds('dismissed')).toEqual([dismissedFindingId]);
    expect(findIds('open')).toEqual([openFindingId]);
    expect(findIds('fixed')).toEqual([fixedFindingId]);
    expect(findIds('closed').toSorted()).toEqual([dismissedFindingId, fixedFindingId].toSorted());
  });

  it('groups events deterministically, masks internal actors, and labels legacy rows', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          id: '00000000-0000-4000-8000-000000000003',
          action: SecurityAuditLogAction.FindingDismissed,
          actor_id: 'admin-user',
          actor_name: 'Ops User',
          actor_type: SecurityAuditLogActorType.KiloAdmin,
          after_state: { status: 'ignored', token: 'secret-token' },
          metadata: { reason_code: 'not_used', actor_email: 'ops@kilocode.ai' },
          occurred_at: '2026-06-02T10:00:00.000Z',
          effective_at: '2026-06-02T10:00:00.000Z',
          finding_snapshot: {
            finding_id: '11111111-1111-4111-8111-111111111111',
            source: 'dependabot',
            source_id: '42',
            repo_full_name: 'kilo/repo',
            title: 'Prototype Pollution in lodash',
            severity: 'high',
            status: 'ignored',
            fixed_at: '2026-06-07T08:00:00.000Z',
            sla_due_at: '2026-06-08T08:00:00.000Z',
          },
        }),
        row({
          id: '00000000-0000-4000-8000-000000000002',
          action: SecurityAuditLogAction.FindingCreated,
          occurred_at: '2026-06-01T10:00:00.000Z',
          effective_at: '2026-06-01T10:00:00.000Z',
        }),
        row({
          id: '00000000-0000-4000-8000-000000000004',
          action: SecurityAuditLogAction.FindingDismissed,
          finding_id: null,
          resource_id: '22222222-2222-4222-8222-222222222222',
          occurred_at: null,
          effective_at: '2026-06-03T10:00:00.000Z',
          finding_snapshot: null,
        }),
      ],
    });

    expect(report.summary).toMatchObject({
      findingCount: 2,
      activityCount: 3,
    });
    expect(report.findings[0].findingId).toBe('11111111-1111-4111-8111-111111111111');
    expect(report.findings[0].events.map(event => event.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ]);
    expect(report.findings[0].events[1].actor).toEqual({
      type: 'user',
      id: '00000000-0000-0000-0000-000000000000',
      displayName: 'Kilo Admin',
      masked: true,
      maskedKind: 'kilo_admin',
    });
    expect(report.findings[0].events[1].afterState).toEqual({ status: 'ignored' });
    expect(report.findings[0].events[1].metadata).toEqual({ reason_code: 'not_used' });
    expect(report.findings[0].sla).toEqual({
      status: 'unknown',
      deadline: '2026-06-08T08:00:00.000Z',
      reason: 'ignored_or_superseded_without_terminal_time',
    });
    expect(report.findings[1]).toMatchObject({
      findingId: '22222222-2222-4222-8222-222222222222',
      title: 'Security Finding 22222222-2222-4222-8222-222222222222',
      hasLegacySupplementalActivity: true,
    });
    expect(report.hasLegacySupplementalActivity).toBe(true);
  });

  it('publishes the dismissal reason and the triage confidence that triggered an auto-dismiss', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingAutoDismissed,
          before_state: { status: 'open' },
          after_state: { status: 'ignored', reason_code: 'not_used' },
          metadata: {
            trigger: 'auto_dismiss_policy',
            dismiss_source: 'triage',
            confidence: 'high',
            correlation_id: 'corr-1',
            reason_code: 'not_used',
          },
        }),
      ],
    });

    expect(report.findings[0].events[0]).toMatchObject({
      action: SecurityAuditLogAction.FindingAutoDismissed,
      afterState: { status: 'ignored', reason_code: 'not_used' },
      metadata: { reason_code: 'not_used', confidence: 'high' },
    });
  });

  it('uses current finding metadata to describe legacy activity', () => {
    const legacyFindingId = '22222222-2222-4222-8222-222222222222';
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          finding_id: null,
          resource_id: legacyFindingId,
          occurred_at: null,
          finding_snapshot: null,
        }),
      ],
      currentFindings: [
        {
          findingId: legacyFindingId,
          snapshot: {
            source: 'dependabot',
            source_id: '84',
            repo_full_name: 'kilo/cloud',
            title: 'Cross-origin request routing in undici',
            severity: 'high',
            status: 'ignored',
            package_name: 'undici',
            package_ecosystem: 'npm',
            manifest_path: 'pnpm-lock.yaml',
            patched_version: '7.28.0',
            first_detected_at: '2026-03-28T17:40:00.000Z',
          },
        },
      ],
    });

    expect(report.findings[0]).toMatchObject({
      findingId: legacyFindingId,
      source: 'dependabot',
      sourceId: '84',
      repository: 'kilo/cloud',
      title: 'Cross-origin request routing in undici',
      severity: 'high',
      status: 'ignored',
      packageName: 'undici',
      packageEcosystem: 'npm',
      manifestPath: 'pnpm-lock.yaml',
      patchedVersion: '7.28.0',
      firstDetectedAt: '2026-03-28T17:40:00.000Z',
      hasLegacySupplementalActivity: true,
    });
  });

  it('prefers recorded snapshots over current finding metadata', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [row({})],
      currentFindings: [
        {
          findingId: '11111111-1111-4111-8111-111111111111',
          snapshot: {
            title: 'Current title',
            severity: 'low',
            repo_full_name: 'kilo/current',
          },
        },
      ],
    });

    expect(report.findings[0]).toMatchObject({
      title: 'Prototype Pollution in lodash',
      severity: 'high',
      repository: 'kilo/repo',
    });
  });

  it('masks actors from persisted classification', () => {
    const rows = [
      row({
        id: '00000000-0000-4000-8000-000000000011',
        actor_id: 'admin-user',
        actor_name: 'Internal Operator',
        actor_type: SecurityAuditLogActorType.KiloAdmin,
      }),
      row({
        id: '00000000-0000-4000-8000-000000000012',
        actor_id: 'customer-user',
        actor_name: 'Customer User',
        actor_type: SecurityAuditLogActorType.CustomerUser,
      }),
      row({
        id: '00000000-0000-4000-8000-000000000013',
        actor_id: 'legacy-user',
        actor_name: 'Legacy User',
        actor_type: null,
      }),
    ];
    const baseParams = {
      owner: {
        type: 'organization' as const,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      rows,
    };

    const customerReport = buildSecurityAgentAuditReportFromRows({
      ...baseParams,
      isRequestingUserKiloAdmin: false,
    });
    expect(customerReport.findings[0].events.map(event => event.actor)).toEqual([
      {
        type: 'user',
        id: '00000000-0000-0000-0000-000000000000',
        displayName: 'Kilo Admin',
        masked: true,
        maskedKind: 'kilo_admin',
      },
      {
        type: 'user',
        id: 'customer-user',
        displayName: 'Customer User',
        masked: false,
      },
      {
        type: 'user',
        id: '00000000-0000-0000-0000-000000000000',
        displayName: 'Masked user',
        masked: true,
        maskedKind: 'user',
      },
    ]);

    const adminReport = buildSecurityAgentAuditReportFromRows({
      ...baseParams,
      isRequestingUserKiloAdmin: true,
    });
    expect(adminReport.findings[0].events[0].actor).toEqual({
      type: 'user',
      id: 'admin-user',
      displayName: 'Internal Operator',
      masked: false,
    });
    expect(adminReport.findings[0].events[2].actor).toEqual({
      type: 'user',
      id: 'legacy-user',
      displayName: 'Legacy User',
      masked: false,
    });
  });

  it('uses earlier recorded timeline evidence when a later legacy snapshot is sparse', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({}),
        row({
          id: '00000000-0000-4000-8000-000000000002',
          action: SecurityAuditLogAction.RemediationPrOpened,
          occurred_at: '2026-06-02T10:00:00.000Z',
          effective_at: '2026-06-02T10:00:00.000Z',
          finding_snapshot: {
            finding_id: '11111111-1111-4111-8111-111111111111',
            source: 'dependabot',
            source_id: '42',
            repo_full_name: 'kilo/repo',
            title: 'Prototype Pollution in lodash',
            severity: 'high',
            status: 'open',
          },
        }),
      ],
    });

    expect(report.findings[0].firstDetectedAt).toBe('2026-06-01T08:00:00.000Z');
    expect(report.findings[0].sla).toEqual({
      status: 'open_past_deadline',
      deadline: '2026-06-08T08:00:00.000Z',
      terminalAt: null,
    });
  });

  it('treats terminal timestamp equality as missed SLA evidence', () => {
    const deadline = '2026-06-08T08:00:00.000Z';
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          finding_snapshot: {
            ...(row({}).finding_snapshot ?? {}),
            status: 'fixed',
            fixed_at: deadline,
            sla_due_at: deadline,
          },
        }),
      ],
    });

    expect(report.findings[0].sla).toEqual({
      status: 'terminal_missed',
      deadline,
      terminalAt: deadline,
    });
  });

  it('treats report cutoff equality as past-deadline SLA evidence', () => {
    const deadline = '2026-06-08T08:00:00.000Z';
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: deadline,
      dataThrough: deadline,
      isRequestingUserKiloAdmin: false,
      rows: [row({})],
    });

    expect(report.findings[0].sla).toEqual({
      status: 'open_past_deadline',
      deadline,
      terminalAt: null,
    });
  });

  it('does not classify a deleted finding as open without a terminal timestamp', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingDeleted,
          after_state: { deleted: true },
        }),
      ],
    });

    expect(report.findings[0]).toMatchObject({
      deleted: true,
      sla: {
        status: 'unknown',
        deadline: '2026-06-08T08:00:00.000Z',
        reason: 'deleted_without_terminal_timestamp',
      },
    });
  });

  it('preserves terminal SLA evidence when a fixed finding is later deleted', () => {
    const deadline = '2026-06-08T08:00:00.000Z';
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingDeleted,
          after_state: { deleted: true },
          finding_snapshot: {
            ...(row({}).finding_snapshot ?? {}),
            status: 'fixed',
            fixed_at: deadline,
            sla_due_at: deadline,
          },
        }),
      ],
    });

    expect(report.findings[0]).toMatchObject({
      deleted: true,
      sla: {
        status: 'terminal_missed',
        deadline,
        terminalAt: deadline,
      },
    });
  });

  it('does not reuse an earlier SLA deadline after a later snapshot records no deadline', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({}),
        row({
          id: '00000000-0000-4000-8000-000000000002',
          action: SecurityAuditLogAction.RemediationPrOpened,
          occurred_at: '2026-06-02T10:00:00.000Z',
          effective_at: '2026-06-02T10:00:00.000Z',
          finding_snapshot: {
            finding_id: '11111111-1111-4111-8111-111111111111',
            source: 'dependabot',
            source_id: '42',
            repo_full_name: 'kilo/repo',
            title: 'Prototype Pollution in lodash',
            severity: 'high',
            status: 'open',
            first_detected_at: '2026-06-01T08:00:00.000Z',
            fixed_at: null,
            sla_due_at: null,
          },
        }),
      ],
    });

    expect(report.findings[0].sla).toEqual({
      status: 'unknown',
      deadline: null,
      reason: 'missing_recorded_deadline',
    });
  });

  it('publishes structured extraction status without raw analysis content', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingAnalysisCompleted,
          after_state: {
            analysis_status: 'completed',
            structured_extraction_status: 'failed',
            suggested_action: 'manual_review',
            raw_markdown: '# Sensitive raw analysis',
          },
          metadata: {
            model_slug: 'analysis/model',
          },
        }),
      ],
    });

    expect(report.findings[0].events[0]).toMatchObject({
      afterState: {
        analysis_status: 'completed',
        structured_extraction_status: 'failed',
        suggested_action: 'manual_review',
      },
      metadata: null,
    });
    expect(report.findings[0].events[0].afterState).not.toHaveProperty('raw_markdown');
  });

  it('publishes user-facing evidence while omitting internal remediation identifiers', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'user',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.RemediationQueued,
          actor_id: '4d857fd4-70b3-48a2-9130-45873d3051c4',
          actor_type: SecurityAuditLogActorType.CustomerUser,
          after_state: {
            remediation_status: 'queued',
            attempt_number: 1,
            remediation_id: '3ade7a41-97de-4089-a331-2a6f3e5ad448',
          },
          metadata: {
            origin: 'manual',
            attempt_id: '7b04b2bc-07c2-4252-bf9f-4dffe03cc7cb',
            branch_name: 'security-remediation/internal-branch',
            remediation_model_slug: 'kilo-auto/balanced',
          },
        }),
      ],
    });

    expect(report.findings[0].events[0]).toMatchObject({
      actor: {
        type: 'user',
        displayName: 'Kilo user',
      },
      afterState: {
        remediation_status: 'queued',
        attempt_number: 1,
      },
      metadata: {
        origin: 'manual',
      },
    });
    expect(report.findings[0].events[0].afterState).not.toHaveProperty('remediation_id');
    expect(report.findings[0].events[0].metadata).not.toHaveProperty('attempt_id');
    expect(report.findings[0].events[0].metadata).not.toHaveProperty('branch_name');
    expect(report.findings[0].events[0].metadata).not.toHaveProperty('remediation_model_slug');
  });

  it('reports only the evidence fields that an action records', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.RemediationPrOpened,
          metadata: {
            origin: 'manual',
            pr_url: 'https://example.test/pr/1',
            validation_count: {
              apiKey: 'a',
              private_key: 'b',
              pat: 'c',
              passphrase: 'd',
              key: 'e',
              api2Key: 'f',
              private_2_key: 'g',
              key2: 'h',
              key2Id: 'kept',
              keys2Count: 3,
              attempt: 2,
            },
          },
          before_state: { remediation_status: { accessKey: 'f', attempt: 1 }, status: 'queued' },
        }),
      ],
    });

    expect(report.findings[0].events[0].metadata).toEqual({
      origin: 'manual',
      pr_url: 'https://example.test/pr/1',
      validation_count: { key2Id: 'kept', keys2Count: 3, attempt: 2 },
    });
    expect(report.findings[0].events[0].beforeState).toEqual({
      remediation_status: { attempt: 1 },
    });
  });

  it('builds a max-event report under the serialized byte budget without truncation', () => {
    const rows = Array.from({ length: SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS }, (_, index) => {
      const occurredAt = new Date(Date.UTC(2026, 5, 1, 0, 0, index)).toISOString();
      return row({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        action:
          index % 2 === 0
            ? SecurityAuditLogAction.FindingCreated
            : SecurityAuditLogAction.FindingStatusChange,
        before_state: index % 2 === 0 ? null : { status: 'open' },
        after_state: index % 2 === 0 ? { status: 'open' } : { status: 'fixed' },
        metadata: { reason_code: 'load_test' },
        occurred_at: occurredAt,
        effective_at: occurredAt,
      });
    });

    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows,
    });

    expect(report.summary.activityCount).toBe(SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS);
    expect(report.findings[0].events).toHaveLength(SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS);
    expect(securityAgentAuditReportSerializedByteLength(report)).toBeLessThanOrEqual(
      SECURITY_AGENT_AUDIT_REPORT_MAX_SERIALIZED_BYTES
    );
    expect(() => assertSecurityAgentAuditReportSerializedByteBudget(report)).not.toThrow();
  });

  it('does not classify ignored or superseded findings as open SLA states', () => {
    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-02T15:00:00.000Z',
      dataThrough: '2026-06-02T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingSuperseded,
          occurred_at: '2026-06-02T10:00:00.000Z',
          effective_at: '2026-06-02T10:00:00.000Z',
          finding_snapshot: {
            finding_id: '11111111-1111-4111-8111-111111111111',
            source: 'dependabot',
            source_id: '42',
            repo_full_name: 'kilo/repo',
            title: 'Prototype Pollution in lodash',
            severity: 'high',
            status: 'ignored',
            sla_due_at: '2026-06-08T08:00:00.000Z',
            canonical_finding_id: '22222222-2222-4222-8222-222222222222',
          },
        }),
      ],
    });

    expect(report.findings[0].sla).toEqual({
      status: 'unknown',
      deadline: '2026-06-08T08:00:00.000Z',
      reason: 'ignored_or_superseded_without_terminal_time',
    });
  });
});

describe('securityAgentAuditReportSerializedByteLength', () => {
  it('matches Buffer.byteLength(JSON.stringify(report)) across JSON edge cases', () => {
    const report = {
      ascii: 'plain text',
      escaped: 'quote " backslash \\ newline\n tab\t carriage\r backspace\b formfeed\f',
      controls: '\u0000\u0001\u001f',
      unicode: 'héllo 世界 🚀',
      surrogatePair: '\ud83d\ude80',
      loneHighSurrogate: '\ud800',
      loneLowSurrogate: '\udfff',
      numbers: [0, -0, 1.5, -1e-7, 1e21, Number.NaN, Infinity, -Infinity],
      booleans: [true, false, null],
      omitted: { undefinedValue: undefined, fn: () => 1, symbol: Symbol('x'), kept: 'yes' },
      arrayValues: [undefined, () => 1, Symbol('x'), null],
      toJSON: {
        toJSON(key: string) {
          return { key, nested: { toJSON: () => 'inner' } };
        },
      },
      keyEscape: { 'a"\\\n\u0001': 'value' },
    };

    for (const value of [report, 'text', 42, null, true]) {
      expect(
        securityAgentAuditReportSerializedByteLength(value as unknown as SecurityAgentAuditReport)
      ).toBe(Buffer.byteLength(JSON.stringify(value), 'utf8'));
    }
  });

  it('enforces byte budget without JSON.stringify or traversing past the limit', () => {
    let laterReads = 0;
    const report = {
      payload: 'x'.repeat(SECURITY_AGENT_AUDIT_REPORT_MAX_SERIALIZED_BYTES),
      get later() {
        laterReads += 1;
        return 'never reached';
      },
    } as unknown as SecurityAgentAuditReport;

    const stringifySpy = jest.spyOn(JSON, 'stringify');
    try {
      let thrown: unknown;
      try {
        assertSecurityAgentAuditReportSerializedByteBudget(report);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(SecurityAgentAuditReportQueryError);
      expect((thrown as SecurityAgentAuditReportQueryError).stage).toBe('budget');
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(laterReads).toBe(0);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});

describe('audit report evidence selection', () => {
  it('does not traverse evidence subtrees for actions without allowed fields', () => {
    const beforeState = new Proxy({} as Record<string, unknown>, {
      ownKeys() {
        throw new Error('before_state should not be traversed');
      },
      getOwnPropertyDescriptor() {
        throw new Error('before_state should not be traversed');
      },
      get() {
        throw new Error('before_state should not be traversed');
      },
    });

    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingCreated,
          before_state: beforeState,
        }),
      ],
    });

    expect(report.findings[0].events[0].beforeState).toBeNull();
  });

  it('ignores discarded evidence properties when selecting allowed fields', () => {
    let discardedReads = 0;
    const beforeState = {
      status: 'open',
      get discarded() {
        discardedReads += 1;
        return { secret: 'traversed' };
      },
    };

    const report = buildSecurityAgentAuditReportFromRows({
      owner: {
        type: 'organization',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Acme',
      },
      period,
      generatedAt: '2026-06-12T15:00:00.000Z',
      dataThrough: '2026-06-12T15:00:00.000Z',
      isRequestingUserKiloAdmin: false,
      rows: [
        row({
          action: SecurityAuditLogAction.FindingStatusChange,
          before_state: beforeState,
        }),
      ],
    });

    expect(report.findings[0].events[0].beforeState).toEqual({ status: 'open' });
    expect(discardedReads).toBe(0);
  });
});

describe('securityAgentAuditReportEventCountBucket', () => {
  it('returns stable non-PII telemetry buckets', () => {
    expect(securityAgentAuditReportEventCountBucket(null)).toBe('unknown');
    expect(securityAgentAuditReportEventCountBucket(0)).toBe('0');
    expect(securityAgentAuditReportEventCountBucket(99)).toBe('1-99');
    expect(securityAgentAuditReportEventCountBucket(999)).toBe('100-999');
    expect(securityAgentAuditReportEventCountBucket(4_999)).toBe('1000-4999');
    expect(securityAgentAuditReportEventCountBucket(10_000)).toBe('5000-10000');
    expect(securityAgentAuditReportEventCountBucket(10_001)).toBe('over-budget');
  });
});

describe('withSecurityAgentAuditReportTimeout', () => {
  it('fails with report query error and stage when budget expires', async () => {
    await expect(
      withSecurityAgentAuditReportTimeout(new Promise(() => {}), 1, 'scan')
    ).rejects.toMatchObject({
      name: 'SecurityAgentAuditReportQueryError',
      message: 'Report query did not finish',
      stage: 'scan',
    });
  });

  it('returns resolved value before budget expires', async () => {
    await expect(
      withSecurityAgentAuditReportTimeout(Promise.resolve('ok'), 50, 'scan')
    ).resolves.toBe('ok');
  });

  it('preserves exported error type for timeout callers', () => {
    expect(new SecurityAgentAuditReportQueryError('x', 'request').stage).toBe('request');
  });
});
