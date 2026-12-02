import type { AuditBatch } from '@kilocode/sts-contracts';
import type { AuditEnvironment } from '../env';
import {
  CREDENTIAL_ISSUANCE_SOURCE,
  CREDENTIAL_ISSUANCE_STREAM,
  CREDENTIAL_ISSUANCE_TYPE,
  isCredentialIssuanceReceipt,
} from './credential-issuance';

/**
 * A queue message carries no producer identity, so the queue names it: each producer has its own
 * audit queue per environment, and only that producer may send to it (the repository guard in
 * services/sts/test/repo enforces the grants). A batch must belong to its queue's producer and
 * environment before any stream sees it:
 *
 * * `kilo-audit-uts[-staging|-local]`: only `uts:<environment>:<0-7>`, one of the 8 UTS audit
 *   shards, with every event `source` equal to `kilo:uts:<environment>`;
 * * `kilo-audit[-staging|-local]`: only `sts:<environment>:<rest>` with `kilo:sts:<environment>`;
 * * `kilo-audit-migration-proxy[-staging|-local]` (design Q66): only
 *   `migration-proxy:<environment>:<rest>` with `kilo:migration-proxy:<environment>`.
 * * Credential issuance has a separate queue, DLQ and exact stream for each enrolled producer.
 *
 * A dead-letter queue (`<queue>-dlq`) names the same producer as its queue.
 */

type Producer = {
  kind: 'uts' | 'sts' | 'migration-proxy';
  environment: 'production' | 'staging' | 'development';
};

const DLQ_SUFFIX = '-dlq';

export const CREDENTIAL_ISSUANCE_QUEUES = {
  production: {
    web: 'kilo-audit-credential-issuance-web',
    uts: 'kilo-audit-credential-issuance-uts',
  },
  staging: {
    web: 'kilo-audit-credential-issuance-web-staging',
    uts: 'kilo-audit-credential-issuance-uts-staging',
  },
  local: {
    web: 'kilo-audit-credential-issuance-web-local',
    uts: 'kilo-audit-credential-issuance-uts-local',
  },
} as const;

type ReceiptQueue = { producer: 'web' | 'uts'; deployment: AuditEnvironment };
const RECEIPT_QUEUES = new Map<string, ReceiptQueue>();
for (const deployment of ['production', 'staging', 'local'] as const) {
  for (const producer of ['web', 'uts'] as const) {
    const queue = CREDENTIAL_ISSUANCE_QUEUES[deployment][producer];
    const identity = { producer, deployment };
    RECEIPT_QUEUES.set(queue, identity);
    RECEIPT_QUEUES.set(`${queue}${DLQ_SUFFIX}`, identity);
  }
}

function hasEventMarker(event: unknown): boolean {
  return (
    typeof event === 'object' &&
    event !== null &&
    (('type' in event && event.type === CREDENTIAL_ISSUANCE_TYPE) ||
      ('source' in event &&
        typeof event.source === 'string' &&
        event.source.startsWith(CREDENTIAL_ISSUANCE_SOURCE)))
  );
}

export function isCredentialIssuanceDelivery(queue: string, batch: unknown): boolean {
  if (RECEIPT_QUEUES.has(queue)) return true;
  if (typeof batch !== 'object' || batch === null) return false;
  return (
    ('stream' in batch &&
      typeof batch.stream === 'string' &&
      batch.stream.startsWith(CREDENTIAL_ISSUANCE_STREAM)) ||
    hasEventMarker(batch) ||
    ('events' in batch && Array.isArray(batch.events) && batch.events.some(hasEventMarker))
  );
}

const QUEUE_PRODUCERS: ReadonlyMap<string, Producer> = new Map([
  ['kilo-audit', { kind: 'sts', environment: 'production' }],
  ['kilo-audit-staging', { kind: 'sts', environment: 'staging' }],
  ['kilo-audit-local', { kind: 'sts', environment: 'staging' }],
  ['kilo-audit-uts', { kind: 'uts', environment: 'production' }],
  ['kilo-audit-uts-staging', { kind: 'uts', environment: 'staging' }],
  // The local UTS runs as `development` (`services/uts/wrangler.dev.jsonc`) and names that
  // environment in its streams and sources.
  ['kilo-audit-uts-local', { kind: 'uts', environment: 'development' }],
  ['kilo-audit-migration-proxy', { kind: 'migration-proxy', environment: 'production' }],
  ['kilo-audit-migration-proxy-staging', { kind: 'migration-proxy', environment: 'staging' }],
  ['kilo-audit-migration-proxy-local', { kind: 'migration-proxy', environment: 'staging' }],
]);

const UTS_SHARD = /^[0-7]$/;

/**
 * `queue_not_allowed`: no producer owns the queue. `stream_not_allowed`: the stream is not one the
 * queue's producer writes in its environment. `source_mismatch`: an event's `source` names another
 * producer or environment.
 */
export type StreamRefusal =
  | 'queue_not_allowed'
  | 'stream_not_allowed'
  | 'source_mismatch'
  | 'environment_mismatch'
  | 'invalid_credential_issuance_receipt';

export function streamRefusal(
  batch: AuditBatch,
  queue: string,
  deployment: AuditEnvironment
): StreamRefusal | null {
  const receiptQueue = RECEIPT_QUEUES.get(queue);
  if (receiptQueue !== undefined) {
    if (deployment !== receiptQueue.deployment) return 'environment_mismatch';
    const environment = deployment === 'local' ? 'development' : deployment;
    if (batch.stream !== `${CREDENTIAL_ISSUANCE_STREAM}${environment}:${receiptQueue.producer}`) {
      return 'stream_not_allowed';
    }
    const source = `${CREDENTIAL_ISSUANCE_SOURCE}${environment}`;
    if (!batch.events.every(event => event.source === source)) return 'source_mismatch';
    return batch.events.every(event => isCredentialIssuanceReceipt(event, receiptQueue.producer))
      ? null
      : 'invalid_credential_issuance_receipt';
  }
  const producer = QUEUE_PRODUCERS.get(
    queue.endsWith(DLQ_SUFFIX) ? queue.slice(0, -DLQ_SUFFIX.length) : queue
  );
  if (producer === undefined) return 'queue_not_allowed';
  const prefix = `${producer.kind}:${producer.environment}:`;
  if (!batch.stream.startsWith(prefix)) return 'stream_not_allowed';
  const rest = batch.stream.slice(prefix.length);
  if (producer.kind === 'uts' ? !UTS_SHARD.test(rest) : rest.length === 0) {
    return 'stream_not_allowed';
  }
  const source = `kilo:${producer.kind}:${producer.environment}`;
  return batch.events.every(
    event => event.source === source && event.type !== CREDENTIAL_ISSUANCE_TYPE
  )
    ? null
    : 'source_mismatch';
}
