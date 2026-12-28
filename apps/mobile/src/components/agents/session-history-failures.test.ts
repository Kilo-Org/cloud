import { sessionSnapshotFailureMessage } from '@kilocode/cloud-agent-sdk/snapshot-page';
import { describe, expect, it, vi } from 'vitest';

import { TELEMETRY_DESCRIPTION_KEY } from '@/lib/telemetry/error-sink';

import {
  SESSION_HISTORY_FAILURES,
  sessionHistoryFailureCopy,
  SessionHistoryFailureError,
} from './session-history-failures';

function declaredTelemetry(error: Error): unknown {
  return Reflect.get(error, TELEMETRY_DESCRIPTION_KEY);
}

describe('SessionHistoryFailureError', () => {
  // Literal rows, so a changed or swapped message or code fails below. The
  // guard case underneath keeps the table exhaustive as kinds are added.
  const FAILURE_ROWS = [
    ['retryable_failure', 'Session history temporarily unavailable', 'INTERNAL_SERVER_ERROR'],
    ['too_large', 'Session history too large to load', 'UNPROCESSABLE_CONTENT'],
    ['invalid_data', 'Session history is unavailable', 'UNPROCESSABLE_CONTENT'],
  ] as const;

  it.each(FAILURE_ROWS)(
    'keeps the %s failure name, message and code the preview reads',
    (kind, message, code) => {
      const error = new SessionHistoryFailureError(SESSION_HISTORY_FAILURES[kind]);

      expect(error.name).toBe('SessionHistoryFailureError');
      expect(error.message).toBe(message);
      expect(error.code).toBe(code);
    }
  );

  it('lists a row for every declared failure kind', () => {
    // `SESSION_HISTORY_FAILURES` uses `satisfies` against the SDK union, so a
    // new kind fails type-checking there; the literal table above has no such
    // guard, and this case keeps it in sync.
    expect(Object.keys(SESSION_HISTORY_FAILURES).sort()).toEqual(
      FAILURE_ROWS.map(([kind]) => kind).sort()
    );
  });

  it.each(FAILURE_ROWS)(
    'keeps the %s failure kind and message in parity with the SDK',
    (kind, message) => {
      const failure = SESSION_HISTORY_FAILURES[kind];
      const canonical = sessionSnapshotFailureMessage(kind);

      expect(failure.kind).toBe(kind);
      expect(failure.message).toBe(canonical.message);
      expect(failure.message).toBe(message);
      expect(canonical.kind).toBe(kind);
    }
  );

  it('derives every failure message from the SDK helper', async () => {
    const sentinelMessages = {
      retryable_failure: 'sdk retryable sentinel',
      too_large: 'sdk too-large sentinel',
      invalid_data: 'sdk invalid-data sentinel',
    } as const;

    vi.resetModules();
    vi.doMock('@kilocode/cloud-agent-sdk/snapshot-page', () => ({
      sessionSnapshotFailureMessage: (kind: keyof typeof sentinelMessages) => ({
        kind,
        message: sentinelMessages[kind],
      }),
    }));

    try {
      const reloaded = await import('./session-history-failures');

      for (const kind of Object.keys(sentinelMessages) as (keyof typeof sentinelMessages)[]) {
        expect(reloaded.SESSION_HISTORY_FAILURES[kind].message).toBe(sentinelMessages[kind]);
      }
    } finally {
      vi.doUnmock('@kilocode/cloud-agent-sdk/snapshot-page');
      vi.resetModules();
    }
  });

  it('files the expected transient outage as one warning with its own kind', () => {
    const error = new SessionHistoryFailureError(SESSION_HISTORY_FAILURES.retryable_failure);

    expect(declaredTelemetry(error)).toEqual({
      level: 'warning',
      fingerprint: ['session-history-page', 'retryable_failure'],
      tags: { 'error.subsystem': 'session-history', 'error.operation': 'read-page' },
    });
  });

  it.each([
    ['too_large', SESSION_HISTORY_FAILURES.too_large],
    ['invalid_data', SESSION_HISTORY_FAILURES.invalid_data],
  ] as const)('keeps the terminal %s outcome at its own error fingerprint', (kind, failure) => {
    const error = new SessionHistoryFailureError(failure);

    expect(declaredTelemetry(error)).toEqual({
      level: 'error',
      fingerprint: ['session-history-page', kind],
      tags: { 'error.subsystem': 'session-history', 'error.operation': 'read-page' },
    });
  });
});

describe('sessionHistoryFailureCopy', () => {
  it.each([
    ['retryable_failure', 'agentChat.session.historyTemporarilyUnavailable', true],
    ['too_large', 'agentChat.session.historyTooLarge', false],
    ['invalid_data', 'agentChat.session.historyUnavailable', false],
  ] as const)('gives the %s kind its copy key and retryability', (kind, copyKey, retryable) => {
    // The kind decides both: a retryable read keeps its Retry, and a terminal
    // read states a page a retry re-reads unchanged.
    expect(sessionHistoryFailureCopy(kind)).toEqual({ copyKey, retryable });
  });
});
