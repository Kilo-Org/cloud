/**
 * Unit tests for the analytics outbox cron drainer (P2-A-04): the orchestration
 * order, batched send/mark work counts, and the summary accounting, with the
 * PostHog client and the DB transitions stubbed. The transitions themselves are
 * covered by `analytics-outbox.integration.test.ts`.
 */
import { randomUUID } from 'crypto';
import { captureMessage } from '@sentry/nextjs';

import { dispatchQueuedAnalyticsEvents } from '@/lib/analytics-outbox/dispatch';
import {
  claimDueOutboxEvents,
  markOutboxDeliveredBatch,
  markOutboxRetryBatch,
  purgeExpired,
  reclaimStaleSendingEvents,
} from '@kilocode/db/analytics-outbox';
import type { AnalyticsEventOutboxRow } from '@kilocode/db/schema';

const mockCapturePostHogBatch = jest.fn();

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: jest.fn(() => ({ capture: jest.fn() })),
  capturePostHogBatch: (...args: unknown[]) => mockCapturePostHogBatch(...args),
  flushPostHog: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  IS_IN_AUTOMATED_TEST: true,
}));

jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

jest.mock('@kilocode/db/analytics-outbox', () => ({
  claimDueOutboxEvents: jest.fn(),
  markOutboxDelivered: jest.fn(),
  markOutboxDeliveredBatch: jest.fn(),
  markOutboxRetry: jest.fn(),
  markOutboxRetryBatch: jest.fn(),
  purgeExpired: jest.fn(),
  reclaimStaleSendingEvents: jest.fn(),
}));

const mockClaimDueOutboxEvents = jest.mocked(claimDueOutboxEvents);
const mockMarkOutboxDeliveredBatch = jest.mocked(markOutboxDeliveredBatch);
const mockMarkOutboxRetryBatch = jest.mocked(markOutboxRetryBatch);
const mockPurgeExpired = jest.mocked(purgeExpired);
const mockReclaimStaleSendingEvents = jest.mocked(reclaimStaleSendingEvents);

function makeRow(overrides: Partial<AnalyticsEventOutboxRow> = {}): AnalyticsEventOutboxRow {
  return {
    id: randomUUID(),
    event_uuid: randomUUID(),
    event_name: 'session_create_settled',
    distinct_id: 'user@example.com',
    properties: { source: 'server' },
    status: 'sending',
    attempts: 0,
    next_attempt_at: null,
    claimed_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    delivered_at: null,
    last_error: null,
    ...overrides,
  };
}

const emptyPurge = {
  outboxDeliveredPurged: 0,
  outboxFailedPurged: 0,
  expiredUnsettledLedgerSettled: 0,
};

describe('dispatchQueuedAnalyticsEvents', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCapturePostHogBatch.mockReset();
    mockCapturePostHogBatch.mockResolvedValue(undefined);
    mockMarkOutboxDeliveredBatch.mockReset();
    mockMarkOutboxDeliveredBatch.mockResolvedValue([]);
    mockMarkOutboxRetryBatch.mockReset();
    mockMarkOutboxRetryBatch.mockResolvedValue([]);
    mockReclaimStaleSendingEvents.mockResolvedValue([]);
    mockClaimDueOutboxEvents.mockResolvedValue([]);
    mockPurgeExpired.mockResolvedValue(emptyPurge);
  });

  it('claims and delivers a due event with the deterministic event_uuid, after the flush', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    let sendFinished = false;
    mockCapturePostHogBatch.mockImplementation(async () => {
      await Promise.resolve();
      sendFinished = true;
    });
    mockMarkOutboxDeliveredBatch.mockImplementation(async () => {
      expect(sendFinished).toBe(true);
      return [row];
    });

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapturePostHogBatch).toHaveBeenCalledTimes(1);
    expect(mockCapturePostHogBatch).toHaveBeenCalledWith([
      {
        distinctId: row.distinct_id,
        event: row.event_name,
        properties: row.properties,
        uuid: row.event_uuid,
      },
    ]);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: row.id, claimedAt: row.claimed_at },
    ]);
    expect(summary).toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
      outboxDeliveredPurged: 0,
      outboxFailedPurged: 0,
      expiredUnsettledLedgerSettled: 0,
    });
  });

  it('sends and marks a claimed batch with one PostHog flush and one DB update', async () => {
    const rows = [makeRow(), makeRow(), makeRow()];
    mockClaimDueOutboxEvents.mockResolvedValueOnce(rows);
    mockMarkOutboxDeliveredBatch.mockResolvedValue(rows);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapturePostHogBatch).toHaveBeenCalledTimes(1);
    expect(mockCapturePostHogBatch.mock.calls[0]?.[0]).toHaveLength(3);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxDeliveredBatch.mock.calls[0]?.[1]).toEqual(
      rows.map(row => ({ eventId: row.id, claimedAt: row.claimed_at }))
    );
    expect(summary.claimed).toBe(3);
    expect(summary.delivered).toBe(3);
  });

  it('walks reclaim, claim, send, delivery, and purge in the required order', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([row]);

    await dispatchQueuedAnalyticsEvents();

    const reclaimOrder = mockReclaimStaleSendingEvents.mock.invocationCallOrder[0];
    const claimOrder = mockClaimDueOutboxEvents.mock.invocationCallOrder[0];
    const sendOrder = mockCapturePostHogBatch.mock.invocationCallOrder[0];
    const markOrder = mockMarkOutboxDeliveredBatch.mock.invocationCallOrder[0];
    const purgeOrder = mockPurgeExpired.mock.invocationCallOrder[0];
    expect(reclaimOrder).toBeLessThan(claimOrder);
    expect(claimOrder).toBeLessThan(sendOrder);
    expect(sendOrder).toBeLessThan(markOrder);
    expect(markOrder).toBeLessThan(purgeOrder);
  });

  it('backs a failed send off for retry with the error recorded', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapturePostHogBatch.mockRejectedValue(new Error('posthog unavailable'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...row, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapturePostHogBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: row.id, claimedAt: row.claimed_at, error: 'posthog unavailable' },
    ]);
    expect(mockMarkOutboxDeliveredBatch).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(captureMessage).mock.calls)).not.toContain(row.distinct_id);
    expect(summary.claimed).toBe(1);
    expect(summary.retried).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.delivered).toBe(0);
  });

  it('backs a rejected async flush off for retry with the error recorded', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapturePostHogBatch.mockRejectedValue(new Error('flush timed out'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...row, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapturePostHogBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: row.id, claimedAt: row.claimed_at, error: 'flush timed out' },
    ]);
    expect(mockMarkOutboxDeliveredBatch).not.toHaveBeenCalled();
    expect(summary.retried).toBe(1);
    expect(summary.delivered).toBe(0);
  });

  it('fails a claimed event terminally when the retry cap is reached', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapturePostHogBatch.mockRejectedValue(new Error('still down'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'failed', row: { ...row, status: 'failed', attempts: 8 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: row.id, claimedAt: row.claimed_at, error: 'still down' },
    ]);
    expect(summary.failed).toBe(1);
    expect(summary.retried).toBe(0);
  });

  it('applies mixed retry and terminal outcomes from one failed batch mark', async () => {
    const retryRow = makeRow();
    const failedRow = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([retryRow, failedRow]);
    mockCapturePostHogBatch.mockRejectedValue(new Error('batch down'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...retryRow, status: 'pending', attempts: 1 } },
      { outcome: 'failed', row: { ...failedRow, status: 'failed', attempts: 8 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxRetryBatch.mock.calls[0]?.[1]).toHaveLength(2);
    expect(summary.retried).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.delivered).toBe(0);
  });

  it('skips a row claimed without a claim token without sending the batch', async () => {
    const row = makeRow({ claimed_at: null });
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapturePostHogBatch).not.toHaveBeenCalled();
    expect(mockMarkOutboxDeliveredBatch).not.toHaveBeenCalled();
    expect(summary.failed).toBe(1);
    expect(summary.delivered).toBe(0);
  });

  it('counts reclaimed stale claims before claiming', async () => {
    mockReclaimStaleSendingEvents.mockResolvedValue([makeRow(), makeRow()]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockReclaimStaleSendingEvents).toHaveBeenCalledWith(expect.anything(), 100);
    expect(summary.reclaimed).toBe(2);
    expect(summary.claimed).toBe(0);
  });

  it('passes the resolved batch limit through to stale reclaim', async () => {
    const summary = await dispatchQueuedAnalyticsEvents({ limit: 7 });

    expect(mockReclaimStaleSendingEvents).toHaveBeenCalledWith(expect.anything(), 7);
    expect(summary.reclaimed).toBe(0);
  });

  it('surfaces the retention purge and ledger backstop counts', async () => {
    mockPurgeExpired.mockResolvedValue({
      outboxDeliveredPurged: 3,
      outboxFailedPurged: 1,
      expiredUnsettledLedgerSettled: 2,
    });

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockPurgeExpired).toHaveBeenCalledTimes(1);
    expect(summary.outboxDeliveredPurged).toBe(3);
    expect(summary.outboxFailedPurged).toBe(1);
    expect(summary.expiredUnsettledLedgerSettled).toBe(2);
  });

  it('claims in bounded batches until no rows are due', async () => {
    const first = makeRow();
    const second = makeRow();
    const rowsById = new Map([
      [first.id, first],
      [second.id, second],
    ]);
    mockClaimDueOutboxEvents.mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);
    mockMarkOutboxDeliveredBatch.mockImplementation(async (_database, inputs) =>
      inputs
        .map(input => rowsById.get(input.eventId))
        .filter((row): row is AnalyticsEventOutboxRow => row !== undefined)
    );

    const summary = await dispatchQueuedAnalyticsEvents({ limit: 2 });

    expect(mockClaimDueOutboxEvents.mock.calls.map(call => call[1])).toEqual([2, 1]);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledTimes(2);
    expect(summary.claimed).toBe(2);
    expect(summary.delivered).toBe(2);
  });

  it('chunks a large claimed batch into bounded PostHog batches', async () => {
    const rows = Array.from({ length: 205 }, () => makeRow());
    const rowsById = new Map(rows.map(row => [row.id, row]));
    mockClaimDueOutboxEvents.mockResolvedValueOnce(rows);
    mockMarkOutboxDeliveredBatch.mockImplementation(async (_database, inputs) =>
      inputs
        .map(input => rowsById.get(input.eventId))
        .filter((row): row is AnalyticsEventOutboxRow => row !== undefined)
    );

    const summary = await dispatchQueuedAnalyticsEvents({ limit: 205 });

    expect(mockCapturePostHogBatch).toHaveBeenCalledTimes(3);
    const sentSizes = mockCapturePostHogBatch.mock.calls.map(call => (call[0] as unknown[]).length);
    expect(sentSizes).toEqual([100, 100, 5]);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledTimes(3);
    const markedSizes = mockMarkOutboxDeliveredBatch.mock.calls.map(
      call => (call[1] as unknown[]).length
    );
    expect(markedSizes).toEqual([100, 100, 5]);
    expect(summary.claimed).toBe(205);
    expect(summary.delivered).toBe(205);
  });

  it('counts a late delivery mark from a reclaimed claim as delivered', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapturePostHogBatch).toHaveBeenCalledTimes(1);
    expect(summary.delivered).toBe(1);
  });

  it('counts a lost claim on retry as retried', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapturePostHogBatch.mockRejectedValue(new Error('posthog unavailable'));
    mockMarkOutboxRetryBatch.mockResolvedValue([]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(summary.retried).toBe(1);
    expect(summary.failed).toBe(0);
  });

  it('stops claiming once the batch limit is exhausted', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([row]);

    await dispatchQueuedAnalyticsEvents({ limit: 1 });

    expect(mockClaimDueOutboxEvents).toHaveBeenCalledTimes(1);
  });
});
