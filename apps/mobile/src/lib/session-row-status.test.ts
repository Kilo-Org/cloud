import { describe, expect, it } from 'vitest';

import { resolveLatestRunFailureKind, selectSessionRowStatusKind } from './session-row-status';

const STATUS_UPDATED_AT = '2026-11-16T11:00:00.000Z';
const FAILURE_TERMINAL_AT = '2026-11-16T11:30:00.000Z';
const OLDER_FAILURE_TERMINAL_AT = '2026-11-16T10:30:00.000Z';

describe('resolveLatestRunFailureKind', () => {
  it.each(['failed', 'system_interrupted'] as const)(
    'returns %s when the latest run ended at or after the status update',
    latestRunFailureKind => {
      expect(
        resolveLatestRunFailureKind({
          status: 'idle',
          status_updated_at: STATUS_UPDATED_AT,
          latest_run_failure_kind: latestRunFailureKind,
          latest_run_terminal_at: STATUS_UPDATED_AT,
        })
      ).toBe(latestRunFailureKind);
      expect(
        resolveLatestRunFailureKind({
          status: 'idle',
          status_updated_at: STATUS_UPDATED_AT,
          latest_run_failure_kind: latestRunFailureKind,
          latest_run_terminal_at: FAILURE_TERMINAL_AT,
        })
      ).toBe(latestRunFailureKind);
    }
  );

  it('parses PostgreSQL status timestamps with parseTimestamp', () => {
    // Hermes' Date parser rejects the PostgreSQL spelling; parseTimestamp
    // normalises it so the comparison still holds on device.
    expect(
      resolveLatestRunFailureKind({
        status: 'idle',
        status_updated_at: '2026-11-16 11:00:00+00',
        latest_run_failure_kind: 'failed',
        latest_run_terminal_at: '2026-11-16T11:30:00.000Z',
      })
    ).toBe('failed');
    expect(
      resolveLatestRunFailureKind({
        status: 'idle',
        status_updated_at: '2026-11-16 11:00:00+00',
        latest_run_failure_kind: 'failed',
        latest_run_terminal_at: '2026-11-16T10:30:00.000Z',
      })
    ).toBeNull();
  });

  it.each([OLDER_FAILURE_TERMINAL_AT, null, undefined])(
    'suppresses the failure when its terminal timestamp is older than the status (%s)',
    latest_run_terminal_at => {
      expect(
        resolveLatestRunFailureKind({
          status: 'idle',
          status_updated_at: STATUS_UPDATED_AT,
          latest_run_failure_kind: 'failed',
          latest_run_terminal_at,
        })
      ).toBeNull();
    }
  );

  it.each(['idle', null, undefined])(
    'surfaces the failure for %s status when the status timestamp is absent',
    status => {
      expect(
        resolveLatestRunFailureKind({
          status,
          status_updated_at: null,
          latest_run_failure_kind: 'system_interrupted',
          latest_run_terminal_at: FAILURE_TERMINAL_AT,
        })
      ).toBe('system_interrupted');
    }
  );

  it.each(['busy', 'retry', 'question', 'permission'] as const)(
    'lets active %s status win over a stored failure when the status timestamp is absent',
    status => {
      expect(
        resolveLatestRunFailureKind({
          status,
          status_updated_at: null,
          latest_run_failure_kind: 'failed',
          latest_run_terminal_at: FAILURE_TERMINAL_AT,
        })
      ).toBeNull();
      expect(
        resolveLatestRunFailureKind({
          status,
          status_updated_at: 'invalid',
          latest_run_failure_kind: 'failed',
          latest_run_terminal_at: FAILURE_TERMINAL_AT,
        })
      ).toBeNull();
    }
  );

  it('treats an unparseable status timestamp as absent', () => {
    expect(
      resolveLatestRunFailureKind({
        status: 'idle',
        status_updated_at: 'invalid',
        latest_run_failure_kind: 'failed',
        latest_run_terminal_at: OLDER_FAILURE_TERMINAL_AT,
      })
    ).toBe('failed');
  });

  it('returns null when the row carries no failure kind', () => {
    expect(
      resolveLatestRunFailureKind({
        status: 'idle',
        status_updated_at: null,
        latest_run_failure_kind: null,
        latest_run_terminal_at: FAILURE_TERMINAL_AT,
      })
    ).toBeNull();
    expect(resolveLatestRunFailureKind({})).toBeNull();
  });
});

describe('selectSessionRowStatusKind', () => {
  it('returns failure below needs-input, scheduled, and live', () => {
    expect(
      selectSessionRowStatusKind({
        needsInput: false,
        live: false,
        failureKind: 'failed',
      })
    ).toBe('failure');
    expect(
      selectSessionRowStatusKind({
        needsInput: true,
        live: false,
        failureKind: 'failed',
      })
    ).toBe('needsInput');
    expect(
      selectSessionRowStatusKind({
        needsInput: false,
        statusKind: 'scheduled',
        live: false,
        failureKind: 'failed',
      })
    ).toBe('scheduled');
    expect(
      selectSessionRowStatusKind({
        needsInput: false,
        live: true,
        failureKind: 'failed',
      })
    ).toBe('live');
  });

  it('keeps the existing precedence when no failure is present', () => {
    expect(selectSessionRowStatusKind({ needsInput: false, live: false })).toBe('none');
    expect(selectSessionRowStatusKind({ needsInput: false, live: false, failureKind: null })).toBe(
      'none'
    );
  });
});
