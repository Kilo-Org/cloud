import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  SESSION_TRANSCRIPT_ACTIVE_TTL_MS,
  SESSION_TRANSCRIPT_CACHE_MAX_ENTRIES,
  SESSION_TRANSCRIPT_TERMINAL_TTL_MS,
  clearSessionTranscriptCache,
  getCachedSessionTranscript,
  getSessionTranscriptCacheSize,
  invalidateSessionTranscriptCache,
} from './session-transcript-cache';

const baseKey = {
  reviewId: '00000000-0000-4000-8000-000000000001',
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

  it('expires active entries after the short active TTL and terminal entries after the longer TTL', async () => {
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
    jest.advanceTimersByTime(SESSION_TRANSCRIPT_ACTIVE_TTL_MS + 1);
    await getCachedSessionTranscript(terminalKey, terminalLoader);
    expect(terminalLoader).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(SESSION_TRANSCRIPT_TERMINAL_TTL_MS);
    await getCachedSessionTranscript(terminalKey, terminalLoader);
    expect(terminalLoader).toHaveBeenCalledTimes(2);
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
    expect(invalidateSessionTranscriptCache({ reviewId: baseKey.reviewId })).toBeGreaterThanOrEqual(
      1
    );
    deferred.resolve(['late result']);
    await inFlight;
    const freshLoader = jest.fn(async () => ['fresh']);
    await getCachedSessionTranscript({ ...baseKey, sessionId: 'in-flight-session' }, freshLoader);
    expect(freshLoader).toHaveBeenCalledTimes(1);
  });
});
