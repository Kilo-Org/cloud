/**
 * Unit tests for the analytics outbox cron drainer (P2-A-04): the orchestration
 * order and the summary accounting, with the PostHog client and the DB
 * transitions stubbed. The transitions themselves are covered by
 * `analytics-outbox.integration.test.ts`.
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

const mockCapture = jest.fn();
const mockFlushPostHog = jest.fn();

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: jest.fn(() => ({ capture: mockCapture })),
  flushPostHog: (...args: unknown[]) => mockFlushPostHog(...args),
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
  markOutboxRetry: jest.fn(),
  markOutboxDeliveredBatch: jest.fn(),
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
    mockCapture.mockReset();
    mockFlushPostHog.mockReset();
    mockFlushPostHog.mockResolvedValue(undefined);
    mockReclaimStaleSendingEvents.mockResolvedValue([]);
    mockClaimDueOutboxEvents.mockResolvedValue([]);
    mockPurgeExpired.mockResolvedValue(emptyPurge);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([]);
    mockMarkOutboxRetryBatch.mockResolvedValue([]);
  });

  it('claims and delivers a due event with the deterministic event_uuid, after the flush', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([row]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: row.distinct_id,
      event: row.event_name,
      properties: row.properties,
      uuid: row.event_uuid,
    });
    // The flush must complete before the row is marked delivered.
    expect(mockFlushPostHog).toHaveBeenCalledTimes(1);
    expect(mockFlushPostHog.mock.invocationCallOrder[0]).toBeLessThan(
      mockMarkOutboxDeliveredBatch.mock.invocationCallOrder[0]
    );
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

  it('flushes and marks a multi-row batch once instead of once per event', async () => {
    const first = makeRow();
    const second = makeRow();
    const third = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([first, second, third]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([first, second, third]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapture).toHaveBeenCalledTimes(3);
    expect(mockFlushPostHog).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: first.id, claimedAt: first.claimed_at },
      { eventId: second.id, claimedAt: second.claimed_at },
      { eventId: third.id, claimedAt: third.claimed_at },
    ]);
    expect(mockFlushPostHog.mock.invocationCallOrder[0]).toBeLessThan(
      mockMarkOutboxDeliveredBatch.mock.invocationCallOrder[0]
    );
    expect(summary.claimed).toBe(3);
    expect(summary.delivered).toBe(3);
  });

  it('walks reclaim, claim, delivery, and purge in the required order', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([row]);

    await dispatchQueuedAnalyticsEvents();

    const reclaimOrder = mockReclaimStaleSendingEvents.mock.invocationCallOrder[0];
    const claimOrder = mockClaimDueOutboxEvents.mock.invocationCallOrder[0];
    const markOrder = mockMarkOutboxDeliveredBatch.mock.invocationCallOrder[0];
    const purgeOrder = mockPurgeExpired.mock.invocationCallOrder[0];
    expect(reclaimOrder).toBeLessThan(claimOrder);
    expect(claimOrder).toBeLessThan(markOrder);
    expect(markOrder).toBeLessThan(purgeOrder);
  });

  it('backs a failed send off for retry with the error recorded', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapture.mockImplementation(() => {
      throw new Error('posthog unavailable');
    });
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...row, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockFlushPostHog).not.toHaveBeenCalled();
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
    mockFlushPostHog.mockRejectedValue(new Error('flush timed out'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...row, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockFlushPostHog).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: row.id, claimedAt: row.claimed_at, error: 'flush timed out' },
    ]);
    expect(mockMarkOutboxDeliveredBatch).not.toHaveBeenCalled();
    expect(summary.retried).toBe(1);
    expect(summary.delivered).toBe(0);
  });

  it('marks all captured rows for retry in one bulk update when flush rejects', async () => {
    const first = makeRow();
    const second = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([first, second]);
    mockFlushPostHog.mockRejectedValue(new Error('flush timed out'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...first, status: 'pending', attempts: 1 } },
      { outcome: 'retried', row: { ...second, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockFlushPostHog).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxDeliveredBatch).not.toHaveBeenCalled();
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: first.id, claimedAt: first.claimed_at, error: 'flush timed out' },
      { eventId: second.id, claimedAt: second.claimed_at, error: 'flush timed out' },
    ]);
    expect(summary.retried).toBe(2);
    expect(summary.delivered).toBe(0);
  });

  it('delivers valid rows and retries capture failures in the same batch', async () => {
    const failing = makeRow();
    const valid = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([failing, valid]);
    let captureCalls = 0;
    mockCapture.mockImplementation(() => {
      captureCalls += 1;
      if (captureCalls === 1) throw new Error('bad payload');
    });
    mockMarkOutboxDeliveredBatch.mockResolvedValue([valid]);
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...failing, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockFlushPostHog).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: valid.id, claimedAt: valid.claimed_at },
    ]);
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: failing.id, claimedAt: failing.claimed_at, error: 'bad payload' },
    ]);
    expect(summary.delivered).toBe(1);
    expect(summary.retried).toBe(1);
    expect(summary.failed).toBe(0);
  });

  it('combines capture failures and flush failures into one bulk retry update', async () => {
    const failing = makeRow();
    const captured = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([failing, captured]);
    mockCapture.mockImplementationOnce(() => {
      throw new Error('bad payload');
    });
    mockFlushPostHog.mockRejectedValue(new Error('flush timed out'));
    mockMarkOutboxRetryBatch.mockResolvedValue([
      { outcome: 'retried', row: { ...failing, status: 'pending', attempts: 1 } },
      { outcome: 'retried', row: { ...captured, status: 'pending', attempts: 1 } },
    ]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockMarkOutboxDeliveredBatch).not.toHaveBeenCalled();
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkOutboxRetryBatch).toHaveBeenCalledWith(expect.anything(), [
      { eventId: failing.id, claimedAt: failing.claimed_at, error: 'bad payload' },
      { eventId: captured.id, claimedAt: captured.claimed_at, error: 'flush timed out' },
    ]);
    expect(summary.retried).toBe(2);
  });

  it('fails a claimed event terminally when the retry cap is reached', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapture.mockImplementation(() => {
      throw new Error('still down');
    });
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

  it('counts reclaimed stale claims before claiming', async () => {
    mockReclaimStaleSendingEvents.mockResolvedValue([makeRow(), makeRow()]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(summary.reclaimed).toBe(2);
    expect(summary.claimed).toBe(0);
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
    mockClaimDueOutboxEvents.mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);
    mockMarkOutboxDeliveredBatch.mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);

    const summary = await dispatchQueuedAnalyticsEvents({ limit: 2 });

    expect(mockClaimDueOutboxEvents.mock.calls.map(call => call[1])).toEqual([2, 1]);
    expect(mockMarkOutboxDeliveredBatch).toHaveBeenCalledTimes(2);
    expect(summary.claimed).toBe(2);
    expect(summary.delivered).toBe(2);
  });

  it('counts a late delivery mark from a reclaimed claim as delivered', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockMarkOutboxDeliveredBatch.mockResolvedValue([]);

    const summary = await dispatchQueuedAnalyticsEvents();

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(summary.delivered).toBe(1);
  });

  it('counts a lost claim on retry as retried', async () => {
    const row = makeRow();
    mockClaimDueOutboxEvents.mockResolvedValueOnce([row]);
    mockCapture.mockImplementation(() => {
      throw new Error('posthog unavailable');
    });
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
