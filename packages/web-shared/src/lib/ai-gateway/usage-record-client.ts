import 'server-only';

import { captureException } from '@sentry/nextjs';
import type { UsageRecordInsertResult } from './processUsage.types';
import { postUsageRegionHandoff, prepareUsageRegionHandoff } from './usage-region-handoff';
import {
  LLM_USAGE_WRITE_PATH,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  UsageRecordResponseSchema,
  toUsageRecordWireBody,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';

/**
 * `APP_URL` keeps `/api/internal/*` on the web app beside the primary. This is the
 * direct handoff, not queue ingress. See packages/web-shared/AGENTS.md, “Usage transport”.
 */

/**
 * Keep the attempt budget above the writer's normal tail latency and below its
 * `maxDuration`. Premature timeouts cause competing writes for the same usage ID,
 * increasing contention just when the writer is slow.
 */
export const ATTEMPT_TIMEOUT_MS = 90_000;
const RETRY_BASE_DELAY_MS = 200;
export const MAX_ATTEMPTS = 2;

/**
 * `unavailable` triggers local reconciliation. A valid `not_recorded` reply is
 * instead an `ok` exchange with a null result: the writer already tried this primary.
 */
export type RemoteUsageRecordOutcome =
  | { kind: 'ok'; result: UsageRecordInsertResult | null }
  | { kind: 'unavailable'; reason: string };

function retryDelayMs(attempt: number): number {
  return RETRY_BASE_DELAY_MS * attempt + Math.random() * RETRY_BASE_DELAY_MS;
}

/**
 * Retry likely transient handoff failures with the same usage ID. A 502 or 503
 * does not prove the writer never ran; the primary deduplicates redeliveries.
 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503;
}

/**
 * A timed-out writer may still be running. Skip another HTTP attempt and let
 * the caller reconcile with the same `core.id`.
 */
function isRetryableError(error: unknown): boolean {
  return (
    !(error instanceof Error || error instanceof DOMException) || error.name !== 'TimeoutError'
  );
}

export async function recordUsageInPrimaryRegion(
  payload: UsageRecordRequest
): Promise<RemoteUsageRecordOutcome> {
  // The mint wait is taken out of the first attempt's budget, so the whole handoff stays
  // within the attempts' timeouts.
  const prepared = await prepareUsageRegionHandoff(LLM_USAGE_WRITE_PATH);
  if (prepared.kind === 'unavailable') {
    return { kind: 'unavailable', reason: prepared.reason };
  }
  const { handoff } = prepared;

  const body = JSON.stringify(toUsageRecordWireBody(payload));
  let lastReason = 'unknown';
  const firstAttemptTimeoutMs = ATTEMPT_TIMEOUT_MS - handoff.elapsedMs;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const response = await postUsageRegionHandoff({
        handoff,
        body,
        timeoutMs: attempt === 1 ? firstAttemptTimeoutMs : ATTEMPT_TIMEOUT_MS,
        headers: { [USAGE_WRITE_SOURCE_HEADER]: USAGE_WRITE_SOURCES.REGION_HANDOFF },
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        lastReason = `http_${response.status}`;
        if (!isRetryableStatus(response.status)) break;
      } else {
        // Read the body inside its own guard. A truncated or non-JSON body throws
        // here, and the outer catch would treat that as a retryable transport
        // failure — but the status was already 2xx, so the write may have
        // committed, exactly like the schema mismatch below. Both must fall back
        // rather than re-send and manufacture a redelivery.
        let responseBody: unknown;
        try {
          responseBody = await response.json();
        } catch {
          lastReason = 'unreadable_response';
          break;
        }
        const parsed = UsageRecordResponseSchema.safeParse(responseBody);
        if (!parsed.success) {
          // A malformed response is not safe to retry: the write may well have
          // committed. Fall back so the caller can reconcile on `core.id`.
          lastReason = 'malformed_response';
          break;
        }
        if (
          parsed.data.status !== 'not_recorded' &&
          parsed.data.result.usageId !== payload.core.id
        ) {
          // Acknowledging another record does not confirm this one. It may still
          // have committed, so fall back and reconcile on `core.id`.
          lastReason = 'mismatched_usage_id';
          break;
        }
        // `duplicate` confirms persistence, not completion of best-effort side effects.
        return { kind: 'ok', result: parsed.data.result };
      }
    } catch (error) {
      lastReason =
        error instanceof Error || error instanceof DOMException ? error.name : 'fetch_failed';
      if (!isRetryableError(error)) break;
    }

    if (attempt < MAX_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, retryDelayMs(attempt)));
    }
  }

  // Visibility for the failure mode this indirection introduces. Without this,
  // a Frankfurt endpoint outage looks like ordinary cross-region slowness.
  console.error('usage record handoff to primary region failed; falling back to local write', {
    reason: lastReason,
    usageId: payload.core.id,
  });
  captureException(new Error('usage record handoff to primary region failed'), {
    tags: { source: 'recordUsageInPrimaryRegion', reason: lastReason },
    extra: { usageId: payload.core.id },
  });

  return { kind: 'unavailable', reason: lastReason };
}
