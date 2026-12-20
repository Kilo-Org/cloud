import {
  INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX,
  INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX,
  INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX,
  internalReadProxyAuditSource,
  isInternalReadProxyAuditEvent,
  isValidInternalReadProxyStreamRest,
  type AuditBatch,
} from '@kilocode/sts-contracts';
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
 * * `kilo-audit-uts[-local]`: only `uts:<environment>:<0-7>`, one of the 8 UTS audit
 *   shards, with every event `source` equal to `kilo:uts:<environment>` and every `type` under
 *   `ai.kilo.uts.`;
 * * `kilo-audit[-local]`: only `sts:<environment>:<rest>` with `kilo:sts:<environment>` and
 *   `ai.kilo.sts.` types;
 * * Credential issuance has a separate queue, DLQ and exact stream for each enrolled producer.
 *
 * A dead-letter queue (`<queue>-dlq`) names the same producer as its queue.
 */

type Producer = {
  kind: 'uts' | 'sts' | 'internal-read-proxy';
  environment: 'production' | 'development';
  deployment: AuditEnvironment;
};

const DLQ_SUFFIX = '-dlq';

export const CREDENTIAL_ISSUANCE_QUEUES = {
  production: {
    web: 'kilo-audit-credential-issuance-web',
    uts: 'kilo-audit-credential-issuance-uts',
  },
  development: {
    web: 'kilo-audit-credential-issuance-web-local',
    uts: 'kilo-audit-credential-issuance-uts-local',
  },
} as const;

type ReceiptQueue = { producer: 'web' | 'uts'; deployment: AuditEnvironment };
const RECEIPT_QUEUES = new Map<string, ReceiptQueue>();
for (const deployment of ['production', 'development'] as const) {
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

const INTERNAL_READ_PROXY_QUEUE_PREFIX = 'kilo-audit-internal-read-proxy';

function hasProxyMarker(event: unknown): boolean {
  return (
    typeof event === 'object' &&
    event !== null &&
    (('type' in event &&
      typeof event.type === 'string' &&
      event.type.startsWith(INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX)) ||
      ('source' in event &&
        typeof event.source === 'string' &&
        event.source.startsWith(INTERNAL_READ_PROXY_AUDIT_SOURCE_PREFIX)))
  );
}

/**
 * Refused internal-read-proxy batches must retain metadata only (never raw unvalidated payload
 * bytes) in the immutable archive, matching credential-issuance quarantine hygiene.
 */
export function isInternalReadProxyDelivery(queue: string, batch: unknown): boolean {
  if (
    queue === INTERNAL_READ_PROXY_QUEUE_PREFIX ||
    queue.startsWith(`${INTERNAL_READ_PROXY_QUEUE_PREFIX}-`)
  ) {
    return true;
  }
  if (typeof batch !== 'object' || batch === null) return false;
  return (
    ('stream' in batch &&
      typeof batch.stream === 'string' &&
      batch.stream.startsWith(INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX)) ||
    hasProxyMarker(batch) ||
    ('events' in batch && Array.isArray(batch.events) && batch.events.some(hasProxyMarker))
  );
}

const QUEUE_PRODUCERS: ReadonlyMap<string, Producer> = new Map([
  ['kilo-audit', { kind: 'sts', environment: 'production', deployment: 'production' }],
  ['kilo-audit-local', { kind: 'sts', environment: 'development', deployment: 'development' }],
  ['kilo-audit-uts', { kind: 'uts', environment: 'production', deployment: 'production' }],
  // The local UTS runs as `development` (`services/uts/wrangler.dev.jsonc`) and names that
  // environment in its streams and sources.
  ['kilo-audit-uts-local', { kind: 'uts', environment: 'development', deployment: 'development' }],
  [
    'kilo-audit-internal-read-proxy',
    { kind: 'internal-read-proxy', environment: 'production', deployment: 'production' },
  ],
  [
    'kilo-audit-internal-read-proxy-local',
    { kind: 'internal-read-proxy', environment: 'development', deployment: 'development' },
  ],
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
  | 'invalid_credential_issuance_receipt'
  | 'invalid_internal_read_proxy_event';

export function streamRefusal(
  batch: AuditBatch,
  queue: string,
  deployment: AuditEnvironment
): StreamRefusal | null {
  const receiptQueue = RECEIPT_QUEUES.get(queue);
  if (receiptQueue !== undefined) {
    if (deployment !== receiptQueue.deployment) return 'environment_mismatch';
    const environment = deployment;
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
  if (producer.kind === 'internal-read-proxy' && deployment !== producer.deployment) {
    return 'environment_mismatch';
  }
  const prefix =
    producer.kind === 'internal-read-proxy'
      ? `${INTERNAL_READ_PROXY_AUDIT_STREAM_PREFIX}${producer.environment}:`
      : `${producer.kind}:${producer.environment}:`;
  if (!batch.stream.startsWith(prefix)) return 'stream_not_allowed';
  const rest = batch.stream.slice(prefix.length);
  if (
    producer.kind === 'uts'
      ? !UTS_SHARD.test(rest)
      : producer.kind === 'internal-read-proxy'
        ? !isValidInternalReadProxyStreamRest(rest)
        : rest.length === 0
  ) {
    return 'stream_not_allowed';
  }
  const source =
    producer.kind === 'internal-read-proxy'
      ? internalReadProxyAuditSource(producer.environment)
      : `kilo:${producer.kind}:${producer.environment}`;
  // STS and UTS emit only their own `ai.kilo.<kind>.` types, so neither can publish another
  // producer's event (an STS denial, an Infisical audit row) under its own source.
  const ownType = `ai.kilo.${producer.kind}.`;
  if (
    !batch.events.every(
      event =>
        event.source === source &&
        (producer.kind === 'internal-read-proxy'
          ? event.type !== CREDENTIAL_ISSUANCE_TYPE
          : event.type.startsWith(ownType))
    )
  ) {
    return 'source_mismatch';
  }
  if (producer.kind === 'internal-read-proxy') {
    return batch.events.every(isInternalReadProxyAuditEvent)
      ? null
      : 'invalid_internal_read_proxy_event';
  }
  return null;
}
