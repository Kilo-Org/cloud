import type { QueueBacklogMetrics } from './queue-backlog';
import {
  readQueueBacklogState,
  transitionQueueBacklogState,
  writeQueueBacklogState,
} from './queue-backlog-state';
import { queryQueueBacklog } from './queue-backlog-query';
import { sendAlertNotification, type AlertPayload } from './notify';
import type { O11ySecretsEnv } from '../secrets';

type QueueBacklogEnv = O11ySecretsEnv & {
  O11Y_ALERT_STATE: KVNamespace;
  O11Y_CF_ACCOUNT_ID: string;
};

type QueryFn = (
  env: Pick<QueueBacklogEnv, 'O11Y_CF_ACCOUNT_ID' | 'STS'>
) => Promise<QueueBacklogMetrics>;

type NotifyFn = (alert: AlertPayload, env: QueueBacklogEnv) => Promise<void>;

export async function evaluateQueueBacklogAlert(
  env: QueueBacklogEnv,
  queryFn: QueryFn = queryQueueBacklog,
  notifyFn: NotifyFn = sendAlertNotification
): Promise<void> {
  const metrics = await queryFn(env);
  const currentState = await readQueueBacklogState(env.O11Y_ALERT_STATE, metrics.queueId);
  const transition = transitionQueueBacklogState(currentState, metrics.backlogCount);

  if (transition.alert !== null) {
    // Session-ingest name/runbook are new metadata that belongs to the page;
    // the usage queue's existing metadata stays on every severity.
    const includeMetadata =
      metrics.pageOnlyMetadata !== true || transition.alert.severity === 'page';
    await notifyFn(
      {
        alertType: 'queue_backlog',
        severity: transition.alert.severity,
        provider: 'cloudflare',
        model: metrics.queueId,
        clientName: 'queues',
        backlogCount: metrics.backlogCount,
        backlogBytes: metrics.backlogBytes,
        thresholdCount: transition.alert.thresholdCount,
        ...(includeMetadata && metrics.queueName ? { queueName: metrics.queueName } : {}),
        ...(includeMetadata && metrics.runbookUrl ? { runbookUrl: metrics.runbookUrl } : {}),
        oldestMessageTimestamp: metrics.oldestMessageTimestamp,
      },
      env
    );
  }

  if (transition.stateChanged) {
    await writeQueueBacklogState(env.O11Y_ALERT_STATE, metrics.queueId, transition.state);
  }
}
