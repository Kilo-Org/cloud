import {
  USAGE_INGEST_HEDGE_QUEUE_DLQ_NAME,
  USAGE_INGEST_MAIN_QUEUE_DLQ_NAME,
  USAGE_INGEST_TAGGED_QUEUE_DLQ_NAME,
} from '@kilocode/worker-utils';
import type { AlertSeverity } from './slo-config';

/**
 * Production usage-ingest DLQ. It has no consumer, so any backlog is unrecorded usage waiting for
 * replay. Derived from the canonical usage queue topology; wrangler config must match it.
 */
export const DEAD_LETTER_QUEUE_NAME = USAGE_INGEST_MAIN_QUEUE_DLQ_NAME;

/** Production DLQ of the dedicated Enkrypt and Exa fallback queue, watched the same way. */
export const ENKRYPT_DEAD_LETTER_QUEUE_NAME = USAGE_INGEST_TAGGED_QUEUE_DLQ_NAME;

// Every unconsumed production `dead_letter_queue` declared at the top level of each service's
// wrangler.jsonc. Staging, dev and test queues are excluded. DLQs with a declared queue consumer
// drain immediately, so their backlog-delta cannot detect dead letters; only unconsumed DLQs are
// watched. The inventory test fails when this list and the wrangler configs drift.
export const DEAD_LETTER_QUEUE_NAMES: readonly string[] = [
  DEAD_LETTER_QUEUE_NAME,
  ENKRYPT_DEAD_LETTER_QUEUE_NAME,
  USAGE_INGEST_HEDGE_QUEUE_DLQ_NAME,
  'session-ingest-dlq',
  'kiloclaw-billing-lifecycle-dlq',
  'kiloclaw-snapshot-restore-dlq',
  'kiloclaw-inbound-email-dlq',
  'notifications-receipts-dlq',
  'cloud-agent-next-report-queue-dlq',
  'security-sync-jobs-dlq',
  'security-dismiss-jobs-dlq',
  'security-auto-analysis-owner-dlq',
  'security-auto-analysis-callback-dlq',
  'security-manual-analysis-command-dlq',
  'security-remediation-attempt-dlq',
  'security-remediation-command-dlq',
  'security-remediation-callback-dlq',
];

export const DEAD_LETTER_QUEUE_SEVERITY: AlertSeverity = 'ticket';
