import { cli_sessions_v2 } from '@kilocode/db/schema';
import type { WorkerDb } from '@kilocode/db/client';
import {
  CloudAgentQueueReportSchema,
  type CloudAgentQueueReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import { withTimeout } from '@kilocode/worker-utils';
import { inArray } from 'drizzle-orm';

import { getPgDb } from '../db/pg.js';
import type { Env } from '../types.js';
import { createCloudAgentReportStore } from './report-store.js';

export const CLOUD_AGENT_REPORT_QUEUE_NAMES = new Set([
  'cloud-agent-next-report-queue',
  'cloud-agent-next-report-queue-dev',
  'cloud-agent-next-report-queue-test',
]);

function parseReportWithoutInvalidDiagnostic(body: unknown) {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('type' in body) ||
    body.type !== 'run.state' ||
    !('run' in body) ||
    typeof body.run !== 'object' ||
    body.run === null ||
    !('diagnostic' in body.run)
  ) {
    return CloudAgentQueueReportSchema.safeParse(body);
  }
  const diagnostic = body.run.diagnostic;
  const run =
    typeof diagnostic === 'object' && diagnostic !== null && 'facts' in diagnostic
      ? {
          ...body.run,
          diagnostic: Object.fromEntries(
            Object.entries(diagnostic).filter(([fieldName]) => fieldName !== 'facts')
          ),
        }
      : body.run;
  const parsed = CloudAgentQueueReportSchema.safeParse({ ...body, run });
  if (parsed.success) {
    return parsed;
  }
  const typedOnly = CloudAgentQueueReportSchema.safeParse({
    ...body,
    run: Object.fromEntries(
      Object.entries(run).filter(([fieldName]) => fieldName !== 'diagnostic')
    ),
  });
  if (typedOnly.success) {
    console.warn('Dropping invalid Cloud Agent report diagnostic');
  }
  return typedOnly;
}

const REPORT_BATCH_CONCURRENCY = 4;

export const GLANCEABLE_REFRESH_TIMEOUT_MS = 5_000;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERROR_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const CAUSE_DEPTH = 5;

function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function readOwnProperty(value: object, key: string): unknown {
  try {
    return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
}

function boundedName(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_NAME.test(value) ? value : undefined;
}

function ownErrorName(value: object): string | undefined {
  return boundedName(readOwnProperty(value, 'name'));
}

function errorConstructorName(value: object): string | undefined {
  const constructor = readProperty(value, 'constructor');
  if (typeof constructor !== 'function') return undefined;
  return boundedName(readProperty(constructor, 'name'));
}

function errorClassName(value: object): string | undefined {
  const ownName = ownErrorName(value);
  const constructorName = errorConstructorName(value);
  if (ownName === 'error' && constructorName === 'DatabaseError') return constructorName;
  if (ownName === undefined || ownName === 'Error') return constructorName ?? ownName;
  return ownName;
}

function isPgDatabaseError(value: object): boolean {
  return errorConstructorName(value) === 'DatabaseError' || ownErrorName(value) === 'DatabaseError';
}

function errorDetails(error: unknown): { errorName: string; sqlState?: string } {
  let errorName: string | undefined;
  let sqlState: string | undefined;
  let current = error;
  for (
    let depth = 0;
    depth < CAUSE_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    if (errorName === undefined) {
      errorName = errorClassName(current);
    }
    if (sqlState === undefined && isPgDatabaseError(current)) {
      const code = readOwnProperty(current, 'code');
      if (typeof code === 'string' && SQLSTATE.test(code)) {
        sqlState = code;
      }
    }
    current = readProperty(current, 'cause');
  }
  const resolvedName = errorName ?? 'Error';
  return sqlState ? { errorName: resolvedName, sqlState } : { errorName: resolvedName };
}

function isDeterministicPersistenceError(sqlState: string | undefined): boolean {
  return sqlState !== undefined && (sqlState.startsWith('22') || sqlState.startsWith('23'));
}

type ValidReportMessage = {
  message: Message<unknown>;
  report: CloudAgentQueueReport;
};

export async function consumeCloudAgentReportBatch(
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> {
  const groups = new Map<string, ValidReportMessage[]>();
  for (const message of batch.messages) {
    const parsed = parseReportWithoutInvalidDiagnostic(message.body);
    if (!parsed.success) {
      console.warn('Dropping malformed Cloud Agent report message', {
        issueCount: parsed.error.issues.length,
      });
      message.ack();
      continue;
    }
    const cloudAgentSessionId = parsed.data.session.cloudAgentSessionId;
    const group = groups.get(cloudAgentSessionId);
    if (group) {
      group.push({ message, report: parsed.data });
    } else {
      groups.set(cloudAgentSessionId, [{ message, report: parsed.data }]);
    }
  }

  const sessionGroups = [...groups.values()];
  const applied: Array<{ cloudAgentSessionId: string; kiloSessionId: string }> = [];
  let refreshDb: WorkerDb | undefined;
  let nextGroup = 0;
  async function worker(): Promise<void> {
    if (nextGroup >= sessionGroups.length) return;
    const db = getPgDb(env);
    refreshDb ??= db;
    const reportStore = createCloudAgentReportStore(db);
    while (nextGroup < sessionGroups.length) {
      const group = sessionGroups[nextGroup++];
      if (!group) continue;
      for (const { message, report } of group) {
        try {
          const result = await reportStore.saveReport(report);
          if (result.outcome === 'missing_parent') {
            console.warn('Retrying Cloud Agent run report without a session anchor', {
              cloudAgentSessionId: report.session.cloudAgentSessionId,
              messageId: report.run.messageId,
              status: report.run.status,
              attempt: message.attempts,
            });
            message.retry();
            continue;
          }
          if (result.outcome === 'conflict') {
            console.error(
              'Dropping Cloud Agent run report with conflicting session parent identity',
              {
                cloudAgentSessionId: report.session.cloudAgentSessionId,
                messageId: report.run.messageId,
              }
            );
            message.ack();
            continue;
          }
          if (result.outcome === 'applied' && result.kiloSessionId) {
            applied.push({
              cloudAgentSessionId: report.session.cloudAgentSessionId,
              kiloSessionId: result.kiloSessionId,
            });
          }
          message.ack();
        } catch (error) {
          const details = errorDetails(error);
          if (isDeterministicPersistenceError(details.sqlState)) {
            console.error('Dropping Cloud Agent report after non-retryable save failure', {
              reportType: report.type,
              cloudAgentSessionId: report.session.cloudAgentSessionId,
              messageId: report.run.messageId,
              attempt: message.attempts,
              ...details,
            });
            message.ack();
            continue;
          }
          console.error('Saving Cloud Agent report failed; message will retry', {
            reportType: report.type,
            cloudAgentSessionId: report.session.cloudAgentSessionId,
            messageId: report.run.messageId,
            attempt: message.attempts,
            ...details,
          });
          message.retry();
        }
      }
    }
  }
  const workerCount = Math.min(REPORT_BATCH_CONCURRENCY, sessionGroups.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const notifications = env.NOTIFICATIONS;
  if (applied.length === 0 || !notifications || !refreshDb) return;

  const kiloSessionIds = [...new Set(applied.map(entry => entry.kiloSessionId))];
  const cloudAgentSessionIdByKiloSessionId = new Map<string, string>();
  for (const entry of applied) {
    if (!cloudAgentSessionIdByKiloSessionId.has(entry.kiloSessionId)) {
      cloudAgentSessionIdByKiloSessionId.set(entry.kiloSessionId, entry.cloudAgentSessionId);
    }
  }
  try {
    // Run liveness can change independently of session status. Refresh only after commit.
    // The lookup and every per-user refresh share one best-effort timeout budget so a
    // stalled downstream RPC cannot hang queue consumption after messages are committed.
    const refreshDeadline = Date.now() + GLANCEABLE_REFRESH_TIMEOUT_MS;
    const remainingRefreshMs = () => Math.max(0, refreshDeadline - Date.now());
    const rows = await withTimeout(
      refreshDb
        .select({
          userId: cli_sessions_v2.kilo_user_id,
          cliSessionId: cli_sessions_v2.session_id,
        })
        .from(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.session_id, kiloSessionIds)),
      remainingRefreshMs(),
      'Cloud Agent glanceable refresh lookup timed out'
    );
    const byUser = new Map<string, { cliSessionIds: Set<string>; cloudAgentSessionId: string }>();
    for (const row of rows) {
      const cloudAgentSessionId = cloudAgentSessionIdByKiloSessionId.get(row.cliSessionId);
      if (!cloudAgentSessionId) continue;
      let entry = byUser.get(row.userId);
      if (!entry) {
        entry = { cliSessionIds: new Set(), cloudAgentSessionId };
        byUser.set(row.userId, entry);
      }
      entry.cliSessionIds.add(row.cliSessionId);
    }
    await Promise.all(
      [...byUser].map(async ([userId, entry]) => {
        try {
          const timeoutMs = remainingRefreshMs();
          if (timeoutMs <= 0) {
            throw new Error('Cloud Agent glanceable refresh budget exhausted');
          }
          await withTimeout(
            notifications.refreshGlanceableSessions({
              userId,
              cliSessionIds: [...entry.cliSessionIds],
            }),
            timeoutMs,
            'Cloud Agent glanceable refresh timed out'
          );
        } catch {
          console.warn('Cloud Agent glanceable refresh failed', {
            cloudAgentSessionId: entry.cloudAgentSessionId,
          });
        }
      })
    );
  } catch {
    for (const cloudAgentSessionId of new Set(applied.map(entry => entry.cloudAgentSessionId))) {
      console.warn('Cloud Agent glanceable refresh failed', { cloudAgentSessionId });
    }
  }
}

export async function removeExpiredCloudAgentReportData(env: Env): Promise<void> {
  const reportStore = createCloudAgentReportStore(getPgDb(env));
  const summary = await reportStore.removeExpiredData();
  if (summary.budgetExhausted) {
    console.warn('Cloud Agent report retention cleanup stopped at budget', {
      queriesExecuted: summary.queriesExecuted,
      sessionsCleaned: summary.sessionsCleaned,
      runsCleaned: summary.runsCleaned,
      runsDeleted: summary.runsDeleted,
      sessionsDeleted: summary.sessionsDeleted,
    });
  }
}
