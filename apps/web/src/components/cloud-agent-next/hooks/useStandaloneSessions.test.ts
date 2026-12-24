import { TRPCClientError } from '@trpc/client';
import {
  getPrLinkRetryDelayMs,
  getSessionActivityRefetchInterval,
  getStandaloneSessionRefetchInterval,
  nextPrLinkVerification,
  nextPrLinkVerificationBatch,
  PR_LINK_ATTEMPT_HISTORY_LIMIT,
  PR_LINK_RETRY_FALLBACK_DELAY_MS,
  PR_LINK_VERIFICATION_BATCH_LIMIT,
  recordPrLinkVerificationAttempt,
  recordPrLinkVerificationRetry,
  shouldRetryPrLinkVerification,
} from './useStandaloneSessions';

describe('standalone polling', () => {
  const now = Date.parse('2026-11-10T12:00:00Z');
  const idle = {
    status: 'idle',
    updated_at: new Date(now).toISOString(),
    latest_run_status: 'completed',
  };
  it('reconciles idle standalone titles every 30 seconds but does not poll an empty list', () => {
    expect(getStandaloneSessionRefetchInterval([idle])).toBe(30_000);
    expect(getStandaloneSessionRefetchInterval([])).toBe(false);
  });
  it.each(['busy', 'retry'])('reconciles stale %s rows at the same interval', status => {
    expect(getStandaloneSessionRefetchInterval([{ ...idle, status }])).toBe(30_000);
  });
  it.each(['queued', 'accepted'])(
    'polls a %s run without treating a cloud-agent ID as activity',
    latest_run_status => {
      expect(getStandaloneSessionRefetchInterval([{ ...idle, latest_run_status }])).toBe(30_000);
    }
  );
  it('polls pending PR information quickly', () => {
    expect(
      getStandaloneSessionRefetchInterval([
        { ...idle, associatedPr: { reviewDecisionPending: true } },
      ])
    ).toBe(5_000);
  });
  it.each(['busy', 'retry'])(
    'uses status_updated_at before updated_at for %s staleness',
    status => {
      const staleStatus = new Date(now - 3 * 60 * 60_000).toISOString();
      const freshUpdated = new Date(now).toISOString();
      const freshStatus = new Date(now).toISOString();
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: staleStatus, updated_at: freshUpdated }],
          now
        )
      ).toBe(false);
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: freshStatus, updated_at: staleStatus }],
          now
        )
      ).toBe(30_000);
      // Falls back to updated_at when no status timestamp was recorded.
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: null, updated_at: staleStatus }],
          now
        )
      ).toBe(false);
    }
  );
  it('keeps open runs polling on updated_at even when status_updated_at is stale', () => {
    const stale = new Date(now - 3 * 60 * 60_000).toISOString();
    const fresh = new Date(now).toISOString();
    expect(
      getSessionActivityRefetchInterval(
        [
          {
            ...idle,
            status: 'idle',
            status_updated_at: stale,
            updated_at: fresh,
            latest_run_status: 'queued',
          },
        ],
        now
      )
    ).toBe(30_000);
    expect(
      getSessionActivityRefetchInterval(
        [{ ...idle, updated_at: stale, latest_run_status: 'accepted' }],
        now
      )
    ).toBe(false);
  });
});

describe('PR verification', () => {
  it('bounds remembered verification attempts and keeps the newest evidence', () => {
    const attempts = new Map<string, string>();
    for (let index = 0; index <= PR_LINK_ATTEMPT_HISTORY_LIMIT; index++)
      recordPrLinkVerificationAttempt(attempts, `ses_${index}`, 'old');
    expect(attempts.size).toBe(PR_LINK_ATTEMPT_HISTORY_LIMIT);
    expect(attempts.has('ses_0')).toBe(false);
    recordPrLinkVerificationAttempt(attempts, 'ses_1', 'new');
    expect(attempts.get('ses_1')).toBe('new');
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'new' }], attempts)
    ).toBeUndefined();
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'changed' }], attempts)
        ?.session_id
    ).toBe('ses_1');
  });
  it('batches unattempted sessions together and skips already-attempted keys', () => {
    const attempts = new Map<string, string>([['ses_1', 'old']]);
    const sessions = [
      { session_id: 'ses_1', prLinkVerificationKey: 'old' },
      { session_id: 'ses_2', prLinkVerificationKey: 'key-2' },
      { session_id: 'ses_3', prLinkVerificationKey: 'key-3' },
      { session_id: 'ses_4', prLinkVerificationKey: 'key-4' },
    ];
    const candidates = nextPrLinkVerificationBatch(sessions, attempts);
    expect(candidates.map(session => session.session_id)).toEqual(['ses_2', 'ses_3', 'ses_4']);
    expect(candidates.length).toBeLessThanOrEqual(PR_LINK_VERIFICATION_BATCH_LIMIT);
  });
  it('retries transport failures only once', () => {
    const error = TRPCClientError.from(new TypeError('Failed to fetch'));
    expect(shouldRetryPrLinkVerification(0, error)).toBe(true);
    expect(shouldRetryPrLinkVerification(1, error)).toBe(false);
    expect(shouldRetryPrLinkVerification(0, new Error('Unknown failure'))).toBe(false);
  });
  it('waits until the server retry deadline before retrying a failed verification', () => {
    const now = Date.parse('2026-11-10T12:00:00Z');
    expect(getPrLinkRetryDelayMs(new Date(now + 60_000).toISOString(), now)).toBe(60_000);
    expect(getPrLinkRetryDelayMs(new Date(now).toISOString(), now)).toBe(0);
    expect(getPrLinkRetryDelayMs(new Date(now - 1).toISOString(), now)).toBe(0);
  });
  it('falls back to the server claim window when no retry deadline reached the client', () => {
    const now = Date.parse('2026-11-10T12:00:00Z');
    expect(PR_LINK_RETRY_FALLBACK_DELAY_MS).toBe(60_000);
    expect(getPrLinkRetryDelayMs(undefined, now)).toBe(PR_LINK_RETRY_FALLBACK_DELAY_MS);
    expect(getPrLinkRetryDelayMs('not-a-date', now)).toBe(PR_LINK_RETRY_FALLBACK_DELAY_MS);
  });
  it('does not release a stale retry after the verification key changes', () => {
    const attempted = new Map<string, string>([['ses_1', 'key-2']]);
    const retried = new Map<string, string>();
    expect(recordPrLinkVerificationRetry(attempted, retried, 'ses_1', 'key-1')).toBe(false);
    expect(attempted.get('ses_1')).toBe('key-2');
    expect(retried.has('ses_1')).toBe(false);
    expect(recordPrLinkVerificationRetry(attempted, retried, 'ses_1', 'key-2')).toBe(true);
    expect(attempted.has('ses_1')).toBe(false);
    expect(retried.get('ses_1')).toBe('key-2');
  });
  it('releases attempts for one retry per verification key after retryable failures', () => {
    const attempted = new Map<string, string>([['ses_1', 'key-1']]);
    const retried = new Map<string, string>();

    expect(recordPrLinkVerificationRetry(attempted, retried, 'ses_1')).toBe(true);
    expect(attempted.has('ses_1')).toBe(false);
    expect(retried.get('ses_1')).toBe('key-1');

    recordPrLinkVerificationAttempt(attempted, 'ses_1', 'key-1');
    expect(recordPrLinkVerificationRetry(attempted, retried, 'ses_1')).toBe(false);
    expect(attempted.get('ses_1')).toBe('key-1');

    recordPrLinkVerificationAttempt(attempted, 'ses_1', 'key-2');
    expect(recordPrLinkVerificationRetry(attempted, retried, 'ses_1')).toBe(true);
    expect(attempted.has('ses_1')).toBe(false);
  });
});
