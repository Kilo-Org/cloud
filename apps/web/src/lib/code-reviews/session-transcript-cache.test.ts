import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS } from '@kilocode/app-shared/code-review';
import {
  SESSION_TRANSCRIPT_ACTIVE_TTL_MS,
  SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES,
  SESSION_TRANSCRIPT_CACHE_MAX_ENTRY_BYTES,
  SESSION_TRANSCRIPT_CACHE_MAX_TOTAL_BYTES,
  SESSION_TRANSCRIPT_TERMINAL_TTL_MS,
  clearSessionTranscriptCache,
  getCachedSessionTranscript,
  getSessionTranscriptCacheSize,
  invalidateSessionTranscriptCache,
} from './session-transcript-cache';

const baseKey = {
  reviewId: '00000000-0000-4000-8000-000000000001',
  ownerScope: 'organization:00000000-0000-4000-8000-000000000002',
  sessionId: 'session-1',
  status: 'running',
  variant: 'v2:full',
};

describe('session transcript cache', () => {
  beforeEach(() => {
    clearSessionTranscriptCache();
    jest.useFakeTimers();
  });

  afterEach(() => {
    clearSessionTranscriptCache();
    jest.useRealTimers();
  });

  it('keeps active TTL above the transcript poll interval and terminal TTL below it', () => {
    expect(SESSION_TRANSCRIPT_ACTIVE_TTL_MS).toBe(
      CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS + 1000
    );
    expect(SESSION_TRANSCRIPT_TERMINAL_TTL_MS).toBe(
      CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS - 500
    );
    expect(SESSION_TRANSCRIPT_ACTIVE_TTL_MS).toBeGreaterThan(
      CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS
    );
    expect(SESSION_TRANSCRIPT_TERMINAL_TTL_MS).toBeLessThan(
      CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS
    );
    expect(SESSION_TRANSCRIPT_TERMINAL_TTL_MS).toBeGreaterThan(0);
  });

  it('deduplicates concurrent reads for the same session and status', async () => {
    const deferred = Promise.withResolvers<string[]>();
    const loader = jest.fn(() => deferred.promise);

    const first = getCachedSessionTranscript(baseKey, loader);
    const second = getCachedSessionTranscript(baseKey, loader);
    await Promise.resolve();

    expect(loader).toHaveBeenCalledTimes(1);
    deferred.resolve(['progress']);
    await expect(Promise.all([first, second])).resolves.toEqual([['progress'], ['progress']]);
  });

  it('expires active entries after the active TTL and terminal entries before the next poll', async () => {
    const activeLoader = jest.fn(async () => ['active']);
    await getCachedSessionTranscript(baseKey, activeLoader);
    await getCachedSessionTranscript(baseKey, activeLoader);
    expect(activeLoader).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(SESSION_TRANSCRIPT_ACTIVE_TTL_MS + 1);
    await getCachedSessionTranscript(baseKey, activeLoader);
    expect(activeLoader).toHaveBeenCalledTimes(2);

    const terminalKey = { ...baseKey, sessionId: 'session-2', status: 'completed' };
    const terminalLoader = jest.fn(async () => ['terminal']);
    await getCachedSessionTranscript(terminalKey, terminalLoader);
    jest.advanceTimersByTime(SESSION_TRANSCRIPT_TERMINAL_TTL_MS + 1);
    await getCachedSessionTranscript(terminalKey, terminalLoader);
    expect(terminalLoader).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(CODE_REVIEW_TRANSCRIPT_POLL_BASE_INTERVAL_MS);
    await getCachedSessionTranscript(terminalKey, terminalLoader);
    expect(terminalLoader).toHaveBeenCalledTimes(3);
  });

  it('keeps cached entries separated by review and owner scope', async () => {
    const firstLoader = jest.fn(async () => ['first review']);
    const secondLoader = jest.fn(async () => ['second review']);
    const thirdLoader = jest.fn(async () => ['second owner']);
    const otherReviewKey = {
      ...baseKey,
      reviewId: '00000000-0000-4000-8000-000000000003',
      ownerScope: 'organization:00000000-0000-4000-8000-000000000004',
    };

    await expect(getCachedSessionTranscript(baseKey, firstLoader)).resolves.toEqual([
      'first review',
    ]);
    await expect(getCachedSessionTranscript(otherReviewKey, secondLoader)).resolves.toEqual([
      'second review',
    ]);
    await expect(
      getCachedSessionTranscript({ ...baseKey, ownerScope: 'personal:user-2' }, thirdLoader)
    ).resolves.toEqual(['second owner']);
    await expect(getCachedSessionTranscript(baseKey, firstLoader)).resolves.toEqual([
      'first review',
    ]);

    expect(firstLoader).toHaveBeenCalledTimes(1);
    expect(secondLoader).toHaveBeenCalledTimes(1);
    expect(thirdLoader).toHaveBeenCalledTimes(1);
    expect(getSessionTranscriptCacheSize()).toBe(3);
  });

  it('sweeps expired entries when another read or write touches the cache', async () => {
    await getCachedSessionTranscript(baseKey, async () => ['stale']);
    jest.advanceTimersByTime(SESSION_TRANSCRIPT_ACTIVE_TTL_MS + 1);
    await getCachedSessionTranscript({ ...baseKey, sessionId: 'session-2' }, async () => ['fresh']);
    expect(getSessionTranscriptCacheSize()).toBe(1);
  });

  it('skips oversized transcripts and evicts entries to stay within the byte budget', async () => {
    const oversizedLoader = jest.fn(async () => [
      'x'.repeat(SESSION_TRANSCRIPT_CACHE_MAX_ENTRY_BYTES),
    ]);
    const oversizedKey = { ...baseKey, sessionId: 'oversized-session' };
    await getCachedSessionTranscript(oversizedKey, oversizedLoader);
    await getCachedSessionTranscript(oversizedKey, oversizedLoader);
    expect(oversizedLoader).toHaveBeenCalledTimes(2);
    expect(getSessionTranscriptCacheSize()).toBe(0);

    const largeTranscript = 'y'.repeat(SESSION_TRANSCRIPT_CACHE_MAX_ENTRY_BYTES - 100);
    const entriesWithinBudget = Math.floor(
      SESSION_TRANSCRIPT_CACHE_MAX_TOTAL_BYTES / (largeTranscript.length + 4)
    );
    for (let index = 0; index < entriesWithinBudget + 1; index += 1) {
      await getCachedSessionTranscript(
        { ...baseKey, sessionId: `large-${index}`, status: 'completed' },
        async () => [largeTranscript]
      );
    }
    expect(getSessionTranscriptCacheSize()).toBe(entriesWithinBudget);
  });

  it('keeps entries separated by status and enforces the maximum size', async () => {
    const statusLoader = jest.fn(async () => ['running']);
    await getCachedSessionTranscript(baseKey, statusLoader);
    await getCachedSessionTranscript({ ...baseKey, status: 'completed' }, async () => [
      'completed',
    ]);
    expect(getSessionTranscriptCacheSize()).toBe(2);
    await getCachedSessionTranscript(baseKey, statusLoader);
    expect(statusLoader).toHaveBeenCalledTimes(1);

    for (let index = 0; index < SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES + 5; index += 1) {
      await getCachedSessionTranscript(
        { ...baseKey, sessionId: `session-${index}`, status: 'running' },
        async () => [`entry-${index}`]
      );
    }
    expect(getSessionTranscriptCacheSize()).toBe(SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES);
  });

  it('never caches empty terminal reads or rejected reads', async () => {
    const terminalKey = { ...baseKey, status: 'completed' };
    const emptyLoader = jest.fn(async () => []);
    await getCachedSessionTranscript(terminalKey, emptyLoader);
    await getCachedSessionTranscript(terminalKey, emptyLoader);
    expect(emptyLoader).toHaveBeenCalledTimes(2);
    expect(getSessionTranscriptCacheSize()).toBe(0);

    const failingLoader = jest
      .fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce(['recovered']);
    await expect(getCachedSessionTranscript(baseKey, failingLoader)).rejects.toThrow('read failed');
    await expect(getCachedSessionTranscript(baseKey, failingLoader)).resolves.toEqual([
      'recovered',
    ]);
    expect(failingLoader).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached and in-flight entries by review or session identity', async () => {
    const loader = jest.fn(async () => ['cached']);
    await getCachedSessionTranscript(baseKey, loader);
    expect(invalidateSessionTranscriptCache({ sessionIds: [baseKey.sessionId] })).toBe(1);
    await getCachedSessionTranscript(baseKey, loader);
    expect(loader).toHaveBeenCalledTimes(2);

    const deferred = Promise.withResolvers<string[]>();
    const inFlight = getCachedSessionTranscript(
      { ...baseKey, sessionId: 'in-flight-session' },
      () => deferred.promise
    );
    expect(invalidateSessionTranscriptCache({ reviewId: baseKey.reviewId })).toBe(2);
    deferred.resolve(['late result']);
    await inFlight;
    await expect(getCachedSessionTranscript(baseKey, loader)).resolves.toEqual(['cached']);
    expect(loader).toHaveBeenCalledTimes(3);
    const freshLoader = jest.fn(async () => ['fresh']);
    await getCachedSessionTranscript({ ...baseKey, sessionId: 'in-flight-session' }, freshLoader);
    expect(freshLoader).toHaveBeenCalledTimes(1);
  });
});
