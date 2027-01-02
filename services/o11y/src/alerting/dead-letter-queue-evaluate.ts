import { DEAD_LETTER_QUEUE_NAME, DEAD_LETTER_QUEUE_SEVERITY } from './dead-letter-queue';
import { queryDeadLetterQueue } from './dead-letter-queue-query';
import { shouldSuppress } from './dedup';
import { sendAlertNotification, type AlertPayload } from './notify';
import type { QueueBacklogMetrics } from './queue-backlog';
import { TICKET_COOLDOWN_SECONDS } from './slo-config';
import type { O11ySecretsEnv } from '../secrets';

type DeadLetterQueueEnv = O11ySecretsEnv & {
  O11Y_ALERT_STATE: KVNamespace;
  O11Y_CF_ACCOUNT_ID: string;
};

type QueryFn = (
  env: Pick<DeadLetterQueueEnv, 'O11Y_CF_ACCOUNT_ID' | 'STS'>,
  queueName: string
) => Promise<QueueBacklogMetrics>;

type NotifyFn = (alert: AlertPayload, env: DeadLetterQueueEnv) => Promise<void>;

type DeadLetterQueueState = {
  baseline: number;
  cooldownUntil: number | null;
};

function markKey(queueName: string): string {
  return `o11y:dead_letter_queue:${queueName}`;
}

function stateKey(queueName: string): string {
  return `o11y:dead_letter_queue:state:${queueName}`;
}

function dimension(queueName: string) {
  return [
    DEAD_LETTER_QUEUE_SEVERITY,
    'dead_letter_queue',
    'cloudflare',
    queueName,
    'queues',
  ] as const;
}

async function readMark(kv: KVNamespace, queueName: string): Promise<number> {
  const mark = Number(await kv.get(markKey(queueName)));
  return Number.isSafeInteger(mark) && mark >= 0 ? mark : 0;
}

function parseState(raw: string | null): DeadLetterQueueState | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { baseline, cooldownUntil } = parsed as Record<string, unknown>;
    if (typeof baseline !== 'number' || !Number.isSafeInteger(baseline) || baseline < 0) {
      return null;
    }
    if (
      cooldownUntil !== null &&
      (typeof cooldownUntil !== 'number' || !Number.isFinite(cooldownUntil))
    ) {
      return null;
    }
    return { baseline, cooldownUntil };
  } catch {
    return null;
  }
}

function queryNamedDeadLetterQueue(
  env: Parameters<QueryFn>[0],
  queueName: string
): Promise<QueueBacklogMetrics> {
  return queryDeadLetterQueue(env, fetch, queueName);
}

/**
 * A DLQ backlog records messages that exhausted their retries. The per-queue state record holds
 * the lowest backlog seen since the last alert (the baseline) and the alert cooldown expiry in one
 * atomic KV write, so alert delivery cannot update one without the other. A backlog above the
 * baseline means new arrivals, which alert at most once per cooldown of DEAD_LETTER_QUEUE_SEVERITY.
 * Each DLQ keeps its own baseline and cooldown. When the canonical record is absent or unreadable,
 * evaluation falls back to the legacy mark key and legacy alert cooldown marker.
 */
export async function evaluateDeadLetterQueueAlert(
  env: DeadLetterQueueEnv,
  queueName: string = DEAD_LETTER_QUEUE_NAME,
  queryFn: QueryFn = queryNamedDeadLetterQueue,
  notifyFn: NotifyFn = sendAlertNotification
): Promise<void> {
  const kv = env.O11Y_ALERT_STATE;
  const metrics = await queryFn(env, queueName);
  const storedState = parseState(await kv.get(stateKey(queueName)));
  const legacyFallback = storedState === null;

  let baseline: number;
  let cooldownUntil: number | null;
  let suppressed: boolean;
  if (storedState) {
    baseline = storedState.baseline;
    cooldownUntil = storedState.cooldownUntil;
    suppressed = cooldownUntil !== null && cooldownUntil > Date.now();
  } else {
    baseline = await readMark(kv, queueName);
    cooldownUntil = null;
    suppressed = await shouldSuppress(kv, ...dimension(queueName));
  }

  let nextBaseline = Math.min(baseline, metrics.backlogCount);
  let nextCooldownUntil = cooldownUntil;

  if (metrics.backlogCount > baseline && !suppressed) {
    await notifyFn(
      {
        alertType: 'dead_letter_queue',
        severity: DEAD_LETTER_QUEUE_SEVERITY,
        provider: 'cloudflare',
        model: queueName,
        clientName: 'queues',
        queueId: metrics.queueId,
        backlogCount: metrics.backlogCount,
        newMessages: metrics.backlogCount - baseline,
        backlogBytes: metrics.backlogBytes,
        oldestMessageTimestamp: metrics.oldestMessageTimestamp,
      },
      env
    );
    nextBaseline = metrics.backlogCount;
    nextCooldownUntil = Date.now() + TICKET_COOLDOWN_SECONDS * 1000;
  }

  if (legacyFallback && suppressed) {
    // An active legacy cooldown owns its own TTL, so keep suppressing and avoid
    // writing a canonical record that would drop it. Still lower the legacy
    // baseline when the backlog shrinks, as the previous implementation did.
    if (nextBaseline !== baseline) {
      await kv.put(markKey(queueName), String(nextBaseline));
    }
    return;
  }

  if (legacyFallback || nextBaseline !== baseline || nextCooldownUntil !== cooldownUntil) {
    const nextState: DeadLetterQueueState = {
      baseline: nextBaseline,
      cooldownUntil: nextCooldownUntil,
    };
    await kv.put(stateKey(queueName), JSON.stringify(nextState));
  }
}
