import { cli_sessions_v2, cloud_agent_sessions } from '@kilocode/db/schema';
import {
  CloudAgentQueueReportSchema,
  type CloudAgentQueueReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import { eq } from 'drizzle-orm';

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
  let nextGroup = 0;
  async function worker(): Promise<void> {
    if (nextGroup >= sessionGroups.length) return;
    const db = getPgDb(env);
    const reportStore = createCloudAgentReportStore(db);
    while (nextGroup < sessionGroups.length) {
      const group = sessionGroups[nextGroup++];
      if (!group) continue;
      let refresh = false;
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
          if (result.outcome === 'applied') refresh = true;
          message.ack();
        } catch {
          console.error('Saving Cloud Agent report failed; message will retry', {
            reportType: report.type,
          });
          message.retry();
        }
      }
      if (refresh && env.NOTIFICATIONS) {
        // Run liveness can change independently of session status. Refresh only after commit.
        const cloudAgentSessionId = group[0]?.report.session.cloudAgentSessionId;
        if (!cloudAgentSessionId) continue;
        try {
          const [session] = await db
            .select({
              userId: cli_sessions_v2.kilo_user_id,
              cliSessionId: cli_sessions_v2.session_id,
            })
            .from(cloud_agent_sessions)
            .innerJoin(
              cli_sessions_v2,
              eq(cli_sessions_v2.session_id, cloud_agent_sessions.kilo_session_id)
            )
            .where(eq(cloud_agent_sessions.cloud_agent_session_id, cloudAgentSessionId))
            .limit(1);
          if (session) {
            await env.NOTIFICATIONS.refreshGlanceableSessions({
              userId: session.userId,
              cliSessionIds: [session.cliSessionId],
            });
          }
        } catch {
          console.warn('Cloud Agent glanceable refresh failed', { cloudAgentSessionId });
        }
      }
    }
  }
  const workerCount = Math.min(REPORT_BATCH_CONCURRENCY, sessionGroups.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

export async function removeExpiredCloudAgentReportData(env: Env): Promise<void> {
  const reportStore = createCloudAgentReportStore(getPgDb(env));
  await reportStore.removeExpiredData();
}
