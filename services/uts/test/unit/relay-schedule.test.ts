import { describe, expect, it } from 'vitest';
import { UNRELAYED_ALERT_SECONDS } from '../../src/audit/maintenance';
import { AuditRowTooLargeError, WatermarkMovedError } from '../../src/audit/relay';
import {
  RELAY_IDLE_DELAYS_MS,
  RELAY_INTERVAL_MS,
  RELAY_MAX_BACKOFF_MS,
  classifyRelayFailure,
  nextRelayRun,
} from '../../src/audit/relay-schedule';
import { IdentityStoreError } from '../../src/db/client';

const details = {
  sqlState: undefined,
  constraint: undefined,
  table: undefined,
  systemCode: undefined,
};

const idle = (idleBefore: number) =>
  nextRelayRun({ kind: 'ran', result: { status: 'idle', sent: 0 } }, 0, idleBefore);

describe('relay schedule', () => {
  it('runs again at once after a run that stopped at its read budget', () => {
    expect(nextRelayRun({ kind: 'ran', result: { status: 'more', sent: 5_000 } }, 3, 2)).toEqual({
      delayMs: 0,
      failedRuns: 0,
      idleRuns: 0,
    });
  });

  it('runs again after the base interval when a run sent every row it found', () => {
    expect(nextRelayRun({ kind: 'ran', result: { status: 'drained', sent: 17 } }, 2, 3)).toEqual({
      delayMs: RELAY_INTERVAL_MS,
      failedRuns: 0,
      idleRuns: 0,
    });
  });

  it('keeps the base interval while a committed row waits behind the transaction horizon', () => {
    let idleRuns = 0;
    for (let run = 0; run < 3; run += 1) {
      const next = nextRelayRun(
        { kind: 'ran', result: { status: 'waiting_horizon', sent: 0 } },
        0,
        idleRuns
      );
      expect(next).toEqual({ delayMs: RELAY_INTERVAL_MS, failedRuns: 0, idleRuns: 0 });
      idleRuns = next.idleRuns;
    }
  });

  it('waits longer after each idle run in a row, and stops at the longest delay', () => {
    expect(idle(0)).toEqual({ delayMs: 5_000, failedRuns: 0, idleRuns: 1 });
    expect(idle(1)).toEqual({ delayMs: 10_000, failedRuns: 0, idleRuns: 2 });
    expect(idle(2)).toEqual({ delayMs: 20_000, failedRuns: 0, idleRuns: 3 });
    // The count stops changing at the longest delay, so an idle shard stops writing it.
    expect(idle(3)).toEqual({ delayMs: 20_000, failedRuns: 0, idleRuns: 3 });
    expect(idle(40)).toEqual({ delayMs: 20_000, failedRuns: 0, idleRuns: 3 });
  });

  it('keeps every idle delay inside the relay-lag alert, with room for the horizon', () => {
    // A row committed just after an idle run is read at the next one, so the longest delay must
    // stay under the age the alert page starts at, and a row that becomes readable just after the
    // read still has the remaining 40 seconds for the run that sends it.
    const longest = Math.max(...RELAY_IDLE_DELAYS_MS);
    expect(longest).toBeLessThanOrEqual(20_000);
    expect(UNRELAYED_ALERT_SECONDS * 1000 - longest).toBeGreaterThanOrEqual(40_000);
  });

  it('waits the longest backoff after a permanent failure and counts it', () => {
    expect(
      nextRelayRun({ kind: 'failed', failure: { kind: 'permanent', reason: 'refused' } }, 0, 2)
    ).toEqual({ delayMs: RELAY_MAX_BACKOFF_MS, failedRuns: 1, idleRuns: 2 });
  });

  it('waits the interval after another runner moved the watermark, without counting a failure', () => {
    expect(nextRelayRun({ kind: 'failed', failure: { kind: 'superseded' } }, 2, 2)).toEqual({
      delayMs: RELAY_INTERVAL_MS,
      failedRuns: 2,
      idleRuns: 2,
    });
  });

  it('doubles the delay per retryable failure up to the cap, keeping the idle count', () => {
    const delays = [0, 1, 2, 3, 4, 40].map(failedBefore =>
      nextRelayRun({ kind: 'failed', failure: { kind: 'retryable', reason: 'x' } }, failedBefore, 2)
    );
    expect(delays.map(next => next.delayMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
    expect(delays.every(next => next.idleRuns === 2)).toBe(true);
  });

  it('classifies each error a run can throw', () => {
    expect(classifyRelayFailure(new WatermarkMovedError(1))).toEqual({ kind: 'superseded' });
    expect(classifyRelayFailure(new AuditRowTooLargeError(1))).toEqual({
      kind: 'permanent',
      reason: 'AuditRowTooLargeError',
    });
    expect(classifyRelayFailure(new IdentityStoreError('permanent', details))).toMatchObject({
      kind: 'permanent',
    });
    expect(classifyRelayFailure(new IdentityStoreError('retryable', details))).toMatchObject({
      kind: 'retryable',
    });
    expect(classifyRelayFailure(new Error('queue down'))).toEqual({
      kind: 'retryable',
      reason: 'Error',
    });
  });
});
