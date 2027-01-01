import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { sessionIdSchema as kiloSessionIdSchema } from '@kilocode/session-ingest-contracts';
import type { WorkerDb } from '@kilocode/db/client';
import {
  CLOUD_AGENT_REPORT_RETENTION_DAYS,
  CloudAgentFailedRunDiagnosticSchema,
  DIAGNOSTIC_RETENTION_MS,
  type CloudAgentQueueReport,
  type CloudAgentRunStateReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import { cloud_agent_session_runs, cloud_agent_sessions } from '@kilocode/db/schema';
import {
  CloudAgentSessionFailureSchema,
  classifyCloudAgentFailure,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { SESSION_ID_RE } from '../shared/protocol.js';

export { CLOUD_AGENT_REPORT_RETENTION_DAYS };

export const CLOUD_AGENT_RETENTION_BATCH_SIZE = 500;
export const CLOUD_AGENT_RETENTION_MAX_BATCHES = 10;
const DIAGNOSTIC_RETENTION_DAYS = DIAGNOSTIC_RETENTION_MS / (24 * 60 * 60 * 1000);

const isoTimestampSchema = z.string().datetime({ offset: true });
const cloudAgentSessionIdSchema = z.string().regex(SESSION_ID_RE);

const createSessionReportSchema = z.object({
  cloudAgentSessionId: cloudAgentSessionIdSchema,
  kiloSessionId: kiloSessionIdSchema,
  initialMessageId: z.string().min(1),
  occurredAt: isoTimestampSchema,
});
const recordSandboxIdentitySchema = z.object({
  cloudAgentSessionId: cloudAgentSessionIdSchema,
  sandboxId: z.string().min(1).max(63),
});
const recordSessionFailureSchema = z
  .object({
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    occurredAt: isoTimestampSchema,
    failure: CloudAgentSessionFailureSchema,
    diagnostic: CloudAgentFailedRunDiagnosticSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (!input.diagnostic) return;
    const occurredAt = Date.parse(input.occurredAt);
    const expiresAt = Date.parse(input.diagnostic.errorExpiresAt);
    if (expiresAt <= occurredAt || expiresAt - occurredAt > DIAGNOSTIC_RETENTION_MS) {
      ctx.addIssue({
        code: 'custom',
        message: `Diagnostic expiry must be after failure time and within ${DIAGNOSTIC_RETENTION_DAYS} days`,
        path: ['diagnostic', 'errorExpiresAt'],
      });
    }
  });

type DatabaseTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
type MutationResult = { applied?: boolean };
type SaveReportResult =
  | { outcome: 'applied'; kiloSessionId: string | null; changed: boolean }
  | { outcome: 'expired' | 'missing_parent' | 'conflict' };
export type SaveReportOutcome = SaveReportResult | { outcome: 'error'; error: unknown };
type ReportingParent = {
  createdAt: string;
  kiloSessionId: string | null;
  initialMessageId: string | null;
};
type StoredRunRow = {
  status: 'queued' | 'accepted' | 'completed' | 'failed' | 'interrupted';
  wrapperRunId: string | null;
  container: NonNullable<CloudAgentRunStateReport['run']['container']> | null;
  queuedAt: string | null;
  dispatchAcceptedAt: string | null;
  agentActivityObservedAt: string | null;
  terminalAt: string | null;
  failureStage: typeof cloud_agent_session_runs.$inferSelect.failure_stage;
  failureCode: typeof cloud_agent_session_runs.$inferSelect.failure_code;
  failureResponsibility: typeof cloud_agent_session_runs.$inferSelect.failure_responsibility;
  failureReason: typeof cloud_agent_session_runs.$inferSelect.failure_reason;
  errorMessageRedacted: string | null;
  errorExpiresAt: string | null;
};

export function retentionCutoff(now: string): string {
  const cutoff = new Date(now);
  cutoff.setUTCDate(cutoff.getUTCDate() - CLOUD_AGENT_REPORT_RETENTION_DAYS);
  return cutoff.toISOString();
}

type ReportingTransactionState = {
  parent: ReportingParent | undefined;
  runs: Map<string, StoredRunRow>;
};
type EnsureReportingParentResult = 'ready' | 'missing_parent' | 'expired' | 'conflict';

async function readReportingParent(
  tx: DatabaseTransaction,
  cloudAgentSessionId: string
): Promise<ReportingParent | undefined> {
  const rows = await tx
    .select({
      createdAt: cloud_agent_sessions.created_at,
      kiloSessionId: cloud_agent_sessions.kilo_session_id,
      initialMessageId: cloud_agent_sessions.initial_message_id,
    })
    .from(cloud_agent_sessions)
    .where(eq(cloud_agent_sessions.cloud_agent_session_id, cloudAgentSessionId))
    .limit(1);
  const row = rows[0];
  if (!row) return undefined;
  return {
    createdAt: row.createdAt,
    kiloSessionId: row.kiloSessionId ?? null,
    initialMessageId: row.initialMessageId,
  };
}

async function readRunRows(
  tx: DatabaseTransaction,
  cloudAgentSessionId: string,
  messageIds: readonly string[]
): Promise<Map<string, StoredRunRow>> {
  const distinctMessageIds = [...new Set(messageIds)];
  if (distinctMessageIds.length === 0) return new Map();
  const rows = await tx
    .select({
      messageId: cloud_agent_session_runs.message_id,
      status: cloud_agent_session_runs.status,
      wrapperRunId: cloud_agent_session_runs.wrapper_run_id,
      container: cloud_agent_session_runs.container,
      queuedAt: cloud_agent_session_runs.queued_at,
      dispatchAcceptedAt: cloud_agent_session_runs.dispatch_accepted_at,
      agentActivityObservedAt: cloud_agent_session_runs.agent_activity_observed_at,
      terminalAt: cloud_agent_session_runs.terminal_at,
      failureStage: cloud_agent_session_runs.failure_stage,
      failureCode: cloud_agent_session_runs.failure_code,
      failureResponsibility: cloud_agent_session_runs.failure_responsibility,
      failureReason: cloud_agent_session_runs.failure_reason,
      errorMessageRedacted: cloud_agent_session_runs.error_message_redacted,
      errorExpiresAt: cloud_agent_session_runs.error_expires_at,
    })
    .from(cloud_agent_session_runs)
    .where(
      and(
        eq(cloud_agent_session_runs.cloud_agent_session_id, cloudAgentSessionId),
        inArray(cloud_agent_session_runs.message_id, distinctMessageIds)
      )
    );
  const runs = new Map<string, StoredRunRow>();
  for (const row of rows) {
    if (row.status == null) continue;
    runs.set(row.messageId, {
      status: row.status,
      wrapperRunId: row.wrapperRunId,
      container: row.container,
      queuedAt: row.queuedAt,
      dispatchAcceptedAt: row.dispatchAcceptedAt,
      agentActivityObservedAt: row.agentActivityObservedAt,
      terminalAt: row.terminalAt,
      failureStage: row.failureStage,
      failureCode: row.failureCode,
      failureResponsibility: row.failureResponsibility,
      failureReason: row.failureReason,
      errorMessageRedacted: row.errorMessageRedacted,
      errorExpiresAt: row.errorExpiresAt,
    });
  }
  return runs;
}

/**
 * How a stored reporting parent differs from the anchor its report carries.
 * The Kilo session is the session identity. The initial message is only the
 * first message the creating caller intended: a lazy prepare records one
 * before any message is admitted, and the client may instead send its first
 * prompt as a follow-up. The anchor names the message actually queued first,
 * so a different initial message rewrites the stored parent instead of
 * refusing every report of a legitimate session.
 */
type ParentIdentity =
  | { kind: 'match' }
  | {
      kind: 'stale_initial_message';
      storedInitialMessageId: string;
      anchorInitialMessageId: string;
    }
  | { kind: 'different_session' };

function compareParentIdentity(
  parent: ReportingParent,
  report: CloudAgentRunStateReport
): ParentIdentity {
  const { kiloSessionId, initialMessageId } = report.session;
  if (kiloSessionId === undefined || initialMessageId === undefined) return { kind: 'match' };
  if (parent.kiloSessionId != null && parent.kiloSessionId !== kiloSessionId) {
    return { kind: 'different_session' };
  }
  if (parent.initialMessageId != null && parent.initialMessageId !== initialMessageId) {
    return {
      kind: 'stale_initial_message',
      storedInitialMessageId: parent.initialMessageId,
      anchorInitialMessageId: initialMessageId,
    };
  }
  return { kind: 'match' };
}

/**
 * Renames the planned initial message to the first message actually queued.
 * The caller holds the reporting-session lock, and the unique initial-message
 * index is checked first so a genuine collision cannot abort the transaction.
 * Returns false when another parent already owns the anchor message.
 */
async function repairReportingParentInitialMessage(
  tx: DatabaseTransaction,
  cloudAgentSessionId: string,
  storedInitialMessageId: string,
  anchorInitialMessageId: string
): Promise<boolean> {
  const occupants = await tx
    .select({ cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id })
    .from(cloud_agent_sessions)
    .where(eq(cloud_agent_sessions.initial_message_id, anchorInitialMessageId))
    .limit(1);
  if (occupants.length > 0) return false;
  const rows = await tx
    .update(cloud_agent_sessions)
    .set({ initial_message_id: anchorInitialMessageId })
    .where(
      and(
        eq(cloud_agent_sessions.cloud_agent_session_id, cloudAgentSessionId),
        eq(cloud_agent_sessions.initial_message_id, storedInitialMessageId)
      )
    )
    .returning({ cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id });
  return rows.length > 0;
}

/**
 * Ensures a reporting parent for a control-plane session that never had an
 * initial turn (worktree and empty chats). The trusted anchor is written at
 * admission; the parent is inserted only inside the retention window and is
 * never updated or refreshed. A concurrent writer may already have created it,
 * so the insert tolerates conflicts and the caller re-reads.
 */
async function ensureReportingParent(
  tx: DatabaseTransaction,
  report: CloudAgentRunStateReport,
  now: string,
  state: ReportingTransactionState
): Promise<EnsureReportingParentResult> {
  const { kiloSessionId, initialMessageId, reportingCreatedAt } = report.session;
  if (
    kiloSessionId === undefined ||
    initialMessageId === undefined ||
    reportingCreatedAt === undefined
  ) {
    return 'missing_parent';
  }
  if (Date.parse(reportingCreatedAt) <= Date.parse(retentionCutoff(now))) {
    return 'expired';
  }

  await tx
    .insert(cloud_agent_sessions)
    .values({
      cloud_agent_session_id: report.session.cloudAgentSessionId,
      kilo_session_id: kiloSessionId,
      initial_message_id: initialMessageId,
      created_at: reportingCreatedAt,
    })
    .onConflictDoNothing();

  const ensured = await readReportingParent(tx, report.session.cloudAgentSessionId);
  if (!ensured) {
    console.error('Cloud Agent report could not ensure its session parent', {
      cloudAgentSessionId: report.session.cloudAgentSessionId,
      messageId: report.run.messageId,
    });
    return 'conflict';
  }
  state.parent = ensured;
  return 'ready';
}

async function lockReportingSession(
  tx: DatabaseTransaction,
  cloudAgentSessionId: string
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${cloudAgentSessionId}, 0))`);
}

function earliestTimestamp(current: string | null, incoming: string | undefined): string | null {
  if (incoming === undefined) return current;
  if (current === null) return incoming;
  return Date.parse(current) <= Date.parse(incoming) ? current : incoming;
}

function isTerminalStatus(status: StoredRunRow['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

function sameValue(current: string | null | undefined, next: string | null | undefined): boolean {
  return (current ?? null) === (next ?? null);
}

function sameTimestamp(
  current: string | null | undefined,
  next: string | null | undefined
): boolean {
  const currentValue = current ?? null;
  const nextValue = next ?? null;
  if (currentValue === nextValue) return true;
  if (currentValue === null || nextValue === null) return false;
  const currentTime = Date.parse(currentValue);
  return Number.isFinite(currentTime) && currentTime === Date.parse(nextValue);
}

function executeRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

function validDiagnostic(run: CloudAgentRunStateReport['run'], now: string) {
  if (run.status !== 'failed' || run.terminalAt === undefined) return undefined;
  const diagnostic = CloudAgentFailedRunDiagnosticSchema.safeParse(run.diagnostic);
  if (!diagnostic.success) return undefined;
  const expiresAt = Date.parse(diagnostic.data.errorExpiresAt);
  const terminalAt = Date.parse(run.terminalAt);
  if (
    expiresAt <= Date.parse(now) ||
    expiresAt <= terminalAt ||
    expiresAt - terminalAt > DIAGNOSTIC_RETENTION_MS
  ) {
    return undefined;
  }
  return {
    error_message_redacted: diagnostic.data.errorMessageRedacted,
    error_expires_at: diagnostic.data.errorExpiresAt,
  };
}

export function createCloudAgentReportStore(db: WorkerDb) {
  async function saveRunReport(
    tx: DatabaseTransaction,
    report: CloudAgentRunStateReport,
    now: string,
    state: ReportingTransactionState
  ): Promise<SaveReportResult> {
    const cloudAgentSessionId = report.session.cloudAgentSessionId;
    if (!state.parent) {
      const ensured = await ensureReportingParent(tx, report, now, state);
      if (ensured !== 'ready') return { outcome: ensured };
    }
    let parent = state.parent;
    if (!parent) return { outcome: 'conflict' };
    const existing = state.runs.get(report.run.messageId);
    const identity = compareParentIdentity(parent, report);
    if (identity.kind === 'different_session') {
      console.error('Cloud Agent report anchor conflicts with existing session parent', {
        cloudAgentSessionId,
        messageId: report.run.messageId,
        mismatch: identity.kind,
      });
      return { outcome: 'conflict' };
    }
    if (Date.parse(parent.createdAt) <= Date.parse(retentionCutoff(now))) {
      return { outcome: 'expired' };
    }
    if (identity.kind === 'stale_initial_message') {
      const repaired = await repairReportingParentInitialMessage(
        tx,
        cloudAgentSessionId,
        identity.storedInitialMessageId,
        identity.anchorInitialMessageId
      );
      if (!repaired) {
        console.error('Cloud Agent report anchor conflicts with existing session parent', {
          cloudAgentSessionId,
          messageId: report.run.messageId,
          mismatch: 'anchor_message_owned_by_other_parent',
        });
        return { outcome: 'conflict' };
      }
      parent = { ...parent, initialMessageId: identity.anchorInitialMessageId };
      state.parent = parent;
      console.warn('Repaired a Cloud Agent session parent from the first queued message', {
        cloudAgentSessionId,
        messageId: report.run.messageId,
      });
    }

    const incoming = report.run;
    const diagnostic = validDiagnostic(incoming, now);
    const container = incoming.container ?? null;

    if (!existing) {
      await tx.insert(cloud_agent_session_runs).values({
        cloud_agent_session_id: cloudAgentSessionId,
        message_id: incoming.messageId,
        wrapper_run_id: incoming.wrapperRunId ?? null,
        container,
        status: incoming.status,
        queued_at: incoming.queuedAt ?? null,
        dispatch_accepted_at: incoming.dispatchAcceptedAt ?? null,
        agent_activity_observed_at: incoming.agentActivityObservedAt ?? null,
        terminal_at: incoming.terminalAt ?? null,
        failure_stage: incoming.failureStage ?? null,
        failure_code: incoming.failureCode ?? null,
        failure_responsibility: incoming.failureResponsibility ?? null,
        failure_reason: incoming.failureReason ?? null,
        ...(diagnostic ?? {}),
      });
      state.runs.set(incoming.messageId, {
        status: incoming.status,
        wrapperRunId: incoming.wrapperRunId ?? null,
        container,
        queuedAt: incoming.queuedAt ?? null,
        dispatchAcceptedAt: incoming.dispatchAcceptedAt ?? null,
        agentActivityObservedAt: incoming.agentActivityObservedAt ?? null,
        terminalAt: incoming.terminalAt ?? null,
        failureStage: incoming.failureStage ?? null,
        failureCode: incoming.failureCode ?? null,
        failureResponsibility: incoming.failureResponsibility ?? null,
        failureReason: incoming.failureReason ?? null,
        errorMessageRedacted: diagnostic?.error_message_redacted ?? null,
        errorExpiresAt: diagnostic?.error_expires_at ?? null,
      });
      return { outcome: 'applied', kiloSessionId: parent.kiloSessionId, changed: true };
    }

    const establishedTerminal = isTerminalStatus(existing.status);
    if (
      existing.container != null &&
      incoming.container !== undefined &&
      (existing.container.provider !== incoming.container.provider ||
        existing.container.sandboxId !== incoming.container.sandboxId ||
        (existing.container.allocationId ?? null) !== (incoming.container.allocationId ?? null) ||
        (existing.container.instanceId ?? null) !== (incoming.container.instanceId ?? null))
    ) {
      console.error('Conflicting Cloud Agent container identity ignored', {
        cloudAgentSessionId,
        messageId: incoming.messageId,
      });
    }
    const incomingTerminal = isTerminalStatus(incoming.status);
    if (establishedTerminal && incomingTerminal && existing.status !== incoming.status) {
      console.error('Conflicting Cloud Agent terminal report ignored', {
        cloudAgentSessionId,
        messageId: incoming.messageId,
        establishedStatus: existing.status,
        incomingStatus: incoming.status,
      });
    }
    const incomingSameTerminal =
      establishedTerminal && incomingTerminal && existing.status === incoming.status;
    if (
      incomingSameTerminal &&
      existing.failureCode !== null &&
      incoming.failureCode !== undefined &&
      existing.failureCode !== incoming.failureCode
    ) {
      console.error('Conflicting Cloud Agent failure classification ignored', {
        cloudAgentSessionId,
        messageId: incoming.messageId,
        establishedStatus: existing.status,
      });
    }
    if (
      incomingSameTerminal &&
      existing.failureResponsibility !== null &&
      incoming.failureResponsibility !== undefined &&
      (existing.failureResponsibility !== incoming.failureResponsibility ||
        existing.failureReason !== incoming.failureReason)
    ) {
      console.error('Conflicting Cloud Agent failure responsibility ignored', {
        cloudAgentSessionId,
        messageId: incoming.messageId,
        establishedStatus: existing.status,
      });
    }
    if (
      existing.wrapperRunId !== null &&
      incoming.wrapperRunId !== undefined &&
      existing.wrapperRunId !== incoming.wrapperRunId
    ) {
      console.error('Conflicting Cloud Agent wrapper run identity ignored', {
        cloudAgentSessionId,
        messageId: incoming.messageId,
      });
    }
    const mayApplyTerminalFacts = !establishedTerminal && incomingTerminal;
    const mayFillTerminalFacts = mayApplyTerminalFacts || incomingSameTerminal;
    const mayFillFailureResponsibility =
      mayFillTerminalFacts &&
      (existing.failureCode === null || existing.failureCode === incoming.failureCode);
    const mayFillDiagnostic =
      mayFillTerminalFacts &&
      incoming.status === 'failed' &&
      (existing.failureStage === null || existing.failureStage === incoming.failureStage) &&
      (existing.failureCode === null || existing.failureCode === incoming.failureCode) &&
      (existing.failureResponsibility === null ||
        incoming.failureResponsibility === undefined ||
        existing.failureResponsibility === incoming.failureResponsibility) &&
      (existing.failureReason === null ||
        incoming.failureReason === undefined ||
        existing.failureReason === incoming.failureReason) &&
      (existing.wrapperRunId === null ||
        incoming.wrapperRunId === undefined ||
        existing.wrapperRunId === incoming.wrapperRunId) &&
      (existing.terminalAt === null ||
        (incoming.terminalAt !== undefined &&
          Date.parse(existing.terminalAt) === Date.parse(incoming.terminalAt)));
    const retainedDiagnostic = {
      error_message_redacted: existing.errorMessageRedacted,
      error_expires_at: existing.errorExpiresAt,
    };
    if (
      existing.errorExpiresAt !== null &&
      Date.parse(existing.errorExpiresAt) <= Date.parse(now)
    ) {
      retainedDiagnostic.error_message_redacted = null;
      retainedDiagnostic.error_expires_at = null;
    } else if (mayFillDiagnostic && diagnostic) {
      retainedDiagnostic.error_message_redacted ??= diagnostic.error_message_redacted;
      retainedDiagnostic.error_expires_at = earliestTimestamp(
        existing.errorExpiresAt,
        diagnostic.error_expires_at
      );
    }
    const status = establishedTerminal
      ? existing.status
      : incomingTerminal || incoming.status === 'accepted'
        ? incoming.status
        : existing.status;
    const wrapperRunId = existing.wrapperRunId ?? incoming.wrapperRunId ?? null;
    const queuedAt = earliestTimestamp(existing.queuedAt ?? null, incoming.queuedAt);
    const dispatchAcceptedAt = earliestTimestamp(
      existing.dispatchAcceptedAt ?? null,
      incoming.dispatchAcceptedAt
    );
    const agentActivityObservedAt = earliestTimestamp(
      existing.agentActivityObservedAt ?? null,
      incoming.agentActivityObservedAt
    );
    const terminalAt = mayApplyTerminalFacts
      ? (incoming.terminalAt ?? null)
      : incomingSameTerminal
        ? (existing.terminalAt ?? incoming.terminalAt ?? null)
        : (existing.terminalAt ?? null);
    const failureStage =
      existing.failureStage ?? (mayFillTerminalFacts ? (incoming.failureStage ?? null) : null);
    const failureCode =
      existing.failureCode ?? (mayFillTerminalFacts ? (incoming.failureCode ?? null) : null);
    const failureResponsibility =
      existing.failureResponsibility ??
      (mayFillFailureResponsibility ? (incoming.failureResponsibility ?? null) : null);
    const failureReason =
      existing.failureReason ??
      (mayFillFailureResponsibility ? (incoming.failureReason ?? null) : null);
    const hasChanges =
      !sameValue(existing.status, status) ||
      !sameValue(existing.wrapperRunId, wrapperRunId) ||
      (existing.container == null && container !== null) ||
      !sameTimestamp(existing.queuedAt, queuedAt) ||
      !sameTimestamp(existing.dispatchAcceptedAt, dispatchAcceptedAt) ||
      !sameTimestamp(existing.agentActivityObservedAt, agentActivityObservedAt) ||
      !sameTimestamp(existing.terminalAt, terminalAt) ||
      !sameValue(existing.failureStage, failureStage) ||
      !sameValue(existing.failureCode, failureCode) ||
      !sameValue(existing.failureResponsibility, failureResponsibility) ||
      !sameValue(existing.failureReason, failureReason) ||
      !sameValue(existing.errorMessageRedacted, retainedDiagnostic.error_message_redacted) ||
      !sameTimestamp(existing.errorExpiresAt, retainedDiagnostic.error_expires_at);
    if (hasChanges) {
      await tx
        .update(cloud_agent_session_runs)
        .set({
          status,
          wrapper_run_id: wrapperRunId,
          ...(existing.container == null ? { container } : {}),
          queued_at: queuedAt,
          dispatch_accepted_at: dispatchAcceptedAt,
          agent_activity_observed_at: agentActivityObservedAt,
          terminal_at: terminalAt,
          failure_stage: failureStage,
          failure_code: failureCode,
          failure_responsibility: failureResponsibility,
          failure_reason: failureReason,
          ...retainedDiagnostic,
        })
        .where(
          and(
            eq(cloud_agent_session_runs.cloud_agent_session_id, cloudAgentSessionId),
            eq(cloud_agent_session_runs.message_id, incoming.messageId)
          )
        );
      state.runs.set(incoming.messageId, {
        status,
        wrapperRunId,
        container: existing.container ?? container,
        queuedAt,
        dispatchAcceptedAt,
        agentActivityObservedAt,
        terminalAt,
        failureStage,
        failureCode,
        failureResponsibility,
        failureReason,
        errorMessageRedacted: retainedDiagnostic.error_message_redacted,
        errorExpiresAt: retainedDiagnostic.error_expires_at,
      });
    }
    return { outcome: 'applied', kiloSessionId: parent.kiloSessionId, changed: hasChanges };
  }

  async function saveReports(
    reports: readonly CloudAgentQueueReport[],
    now = new Date().toISOString()
  ): Promise<SaveReportOutcome[]> {
    if (reports.length === 0) return [];
    const cloudAgentSessionId = reports[0]?.session.cloudAgentSessionId;
    if (
      !cloudAgentSessionId ||
      reports.some(report => report.session.cloudAgentSessionId !== cloudAgentSessionId)
    ) {
      throw new Error('saveReports requires reports for one Cloud Agent session');
    }
    return db.transaction(async tx => {
      await lockReportingSession(tx, cloudAgentSessionId);
      const state: ReportingTransactionState = {
        parent: await readReportingParent(tx, cloudAgentSessionId),
        runs: await readRunRows(
          tx,
          cloudAgentSessionId,
          reports.map(report => report.run.messageId)
        ),
      };
      const results: SaveReportOutcome[] = [];
      for (const report of reports) {
        const snapshotParent = state.parent ? { ...state.parent } : undefined;
        const messageId = report.run.messageId;
        const snapshotRun = state.runs.get(messageId);
        const savedRun = snapshotRun ? { ...snapshotRun } : undefined;
        try {
          const result = await tx.transaction(savepoint =>
            saveRunReport(savepoint, report, now, state)
          );
          results.push(result);
        } catch (error) {
          state.parent = snapshotParent;
          if (savedRun) {
            state.runs.set(messageId, savedRun);
          } else {
            state.runs.delete(messageId);
          }
          results.push({ outcome: 'error', error });
        }
      }
      return results;
    });
  }

  return {
    saveReports,

    async saveReport(
      report: CloudAgentQueueReport,
      now = new Date().toISOString()
    ): Promise<SaveReportResult> {
      const [result] = await saveReports([report], now);
      if (!result) throw new Error('Cloud Agent report save returned no result');
      if (result.outcome === 'error') throw result.error;
      return result;
    },

    async removeExpiredData(
      now = new Date().toISOString(),
      options?: { batchSize?: number; maxBatches?: number }
    ): Promise<void> {
      const batchSize = options?.batchSize ?? CLOUD_AGENT_RETENTION_BATCH_SIZE;
      if (!Number.isInteger(batchSize) || batchSize <= 0) {
        throw new RangeError('batchSize must be a positive integer');
      }
      const maxBatches = options?.maxBatches ?? CLOUD_AGENT_RETENTION_MAX_BATCHES;
      if (!Number.isInteger(maxBatches) || maxBatches <= 0) {
        throw new RangeError('maxBatches must be a positive integer');
      }

      for (let batch = 0; batch < maxBatches; batch += 1) {
        const result = await db.execute(sql`
          WITH batch AS (
            SELECT "cloud_agent_session_id"
            FROM "cloud_agent_sessions"
            WHERE "error_expires_at" IS NOT NULL
              AND "error_expires_at" <= ${now}
            ORDER BY "error_expires_at" ASC, "cloud_agent_session_id" ASC
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE "cloud_agent_sessions"
          SET "error_message_redacted" = NULL, "error_expires_at" = NULL
          WHERE "cloud_agent_session_id" IN (
            SELECT "cloud_agent_session_id" FROM batch
          )
          RETURNING "cloud_agent_session_id"
        `);
        if (executeRows(result).length < batchSize) break;
      }

      for (let batch = 0; batch < maxBatches; batch += 1) {
        const result = await db.execute(sql`
          WITH batch AS (
            SELECT "cloud_agent_session_id", "message_id"
            FROM "cloud_agent_session_runs"
            WHERE "error_expires_at" IS NOT NULL
              AND "error_expires_at" <= ${now}
            ORDER BY "error_expires_at" ASC, "cloud_agent_session_id" ASC, "message_id" ASC
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE "cloud_agent_session_runs"
          SET "error_message_redacted" = NULL, "error_expires_at" = NULL
          WHERE ("cloud_agent_session_id", "message_id") IN (
            SELECT "cloud_agent_session_id", "message_id" FROM batch
          )
          RETURNING "cloud_agent_session_id", "message_id"
        `);
        if (executeRows(result).length < batchSize) break;
      }

      const cutoff = retentionCutoff(now);
      let cursor: { createdAt: string; cloudAgentSessionId: string } | null = null;
      let childBatchesRemaining = maxBatches;
      for (let page = 0; page < maxBatches; page += 1) {
        const cursorCondition =
          cursor === null
            ? sql``
            : sql`AND ("created_at", "cloud_agent_session_id") > (${cursor.createdAt}::timestamptz, ${cursor.cloudAgentSessionId})`;
        const result = await db.execute(sql`
          SELECT "cloud_agent_session_id", "created_at"::text AS "created_at"
          FROM "cloud_agent_sessions"
          WHERE "created_at" <= ${cutoff}
            ${cursorCondition}
          ORDER BY "created_at" ASC, "cloud_agent_session_id" ASC
          LIMIT ${batchSize}
        `);
        const rows = executeRows(result);
        if (rows.length === 0) break;

        const sessionIds = rows.map(row => String(row.cloud_agent_session_id));
        const sessionIdList = sql.join(
          sessionIds.map(cloudAgentSessionId => sql`${cloudAgentSessionId}`),
          sql`, `
        );

        let childBudgetExhaustedOnFullBatch = false;
        while (childBatchesRemaining > 0) {
          const childResult = await db.execute(sql`
            WITH batch AS (
              SELECT "cloud_agent_session_id", "message_id"
              FROM "cloud_agent_session_runs"
              WHERE "cloud_agent_session_id" IN (${sessionIdList})
              ORDER BY "cloud_agent_session_id" ASC, "message_id" ASC
              LIMIT ${batchSize}
              FOR UPDATE SKIP LOCKED
            )
            DELETE FROM "cloud_agent_session_runs"
            WHERE ("cloud_agent_session_id", "message_id") IN (
              SELECT "cloud_agent_session_id", "message_id" FROM batch
            )
            RETURNING "cloud_agent_session_id", "message_id"
          `);
          childBatchesRemaining -= 1;
          if (executeRows(childResult).length < batchSize) break;
          if (childBatchesRemaining === 0) {
            childBudgetExhaustedOnFullBatch = true;
            break;
          }
        }
        if (childBudgetExhaustedOnFullBatch) return;

        await db.execute(sql`
          WITH batch AS (
            SELECT "cloud_agent_session_id"
            FROM "cloud_agent_sessions"
            WHERE "cloud_agent_session_id" IN (${sessionIdList})
              AND NOT EXISTS (
                SELECT 1
                FROM "cloud_agent_session_runs"
                WHERE "cloud_agent_session_runs"."cloud_agent_session_id" = "cloud_agent_sessions"."cloud_agent_session_id"
              )
            ORDER BY "cloud_agent_session_id" ASC
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED
          )
          DELETE FROM "cloud_agent_sessions"
          WHERE "cloud_agent_session_id" IN (
            SELECT "cloud_agent_session_id" FROM batch
          )
          RETURNING "cloud_agent_session_id"
        `);

        const last = rows.at(-1);
        if (!last) break;
        cursor = {
          createdAt: String(last.created_at),
          cloudAgentSessionId: String(last.cloud_agent_session_id),
        };
        if (rows.length < batchSize) break;
        if (childBatchesRemaining === 0) break;
      }
    },

    async createSessionReport(rawInput: z.input<typeof createSessionReportSchema>): Promise<void> {
      const input = createSessionReportSchema.parse(rawInput);
      await db
        .insert(cloud_agent_sessions)
        .values({
          cloud_agent_session_id: input.cloudAgentSessionId,
          kilo_session_id: input.kiloSessionId,
          initial_message_id: input.initialMessageId,
          created_at: input.occurredAt,
        })
        .onConflictDoNothing({ target: cloud_agent_sessions.cloud_agent_session_id });
    },

    async recordSandboxIdentity(
      rawInput: z.input<typeof recordSandboxIdentitySchema>
    ): Promise<MutationResult> {
      const input = recordSandboxIdentitySchema.parse(rawInput);
      const rows = await db
        .update(cloud_agent_sessions)
        .set({ sandbox_id: input.sandboxId })
        .where(
          and(
            eq(cloud_agent_sessions.cloud_agent_session_id, input.cloudAgentSessionId),
            isNull(cloud_agent_sessions.sandbox_id)
          )
        )
        .returning({ cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id });
      return { applied: rows.length > 0 };
    },

    async recordSessionFailure(
      rawInput: z.input<typeof recordSessionFailureSchema>
    ): Promise<MutationResult> {
      const input = recordSessionFailureSchema.parse(rawInput);
      const classification = classifyCloudAgentFailure({
        source: 'setup',
        stage: input.failure.stage,
        code: input.failure.code,
        ...(input.failure.stage === 'initial_admission'
          ? { admissionCode: input.failure.admissionCode }
          : {}),
      });
      const rows = await db
        .update(cloud_agent_sessions)
        .set({
          failure_at: input.occurredAt,
          failure_stage: input.failure.stage,
          failure_code: input.failure.code,
          failure_responsibility: classification.responsibility,
          failure_reason: classification.reason,
          ...(input.diagnostic
            ? {
                error_message_redacted: input.diagnostic.errorMessageRedacted,
                error_expires_at: input.diagnostic.errorExpiresAt,
              }
            : {}),
        })
        .where(
          and(
            eq(cloud_agent_sessions.cloud_agent_session_id, input.cloudAgentSessionId),
            isNull(cloud_agent_sessions.failure_at)
          )
        )
        .returning({ cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id });
      return { applied: rows.length > 0 };
    },
  };
}
