import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as GmailWatchRenewalModule from './gmail-watch-renewal';

describe('gmail-watch-renewal', () => {
  let startWatchRenewal: typeof GmailWatchRenewalModule.startWatchRenewal;
  let stopWatchRenewal: typeof GmailWatchRenewalModule.stopWatchRenewal;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const mod = await import('./gmail-watch-renewal');
    startWatchRenewal = mod.startWatchRenewal;
    stopWatchRenewal = mod.stopWatchRenewal;
  });

  afterEach(() => {
    stopWatchRenewal();
    vi.useRealTimers();
  });

  it('logs outcomes without the account or child-process error details', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const email = 'user@example.test';
    const spawn = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error(`gog --account ${email}`));
    try {
      startWatchRenewal(email, spawn);
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 24 * 60 * 60 * 1000);
      expect(log.mock.calls).toEqual([['[gmail-watch-renewal] Renewed watch']]);
      expect(error.mock.calls).toEqual([['[gmail-watch-renewal] Watch renewal command failed']]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('does not spawn immediately on start', () => {
    const spawn = vi.fn();
    startWatchRenewal('user@gmail.com', spawn);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('spawns gog gmail watch renew after 1 hour', () => {
    const spawn = vi.fn();
    startWatchRenewal('user@gmail.com', spawn);

    vi.advanceTimersByTime(60 * 60 * 1000);

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(['gmail', 'watch', 'renew', '--account', 'user@gmail.com']);
  });

  it('repeats every 24 hours after the initial 1-hour delay', () => {
    const spawn = vi.fn();
    startWatchRenewal('user@gmail.com', spawn);

    // Advance past initial 1-hour delay
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(spawn).toHaveBeenCalledTimes(1);

    // Each 24-hour tick triggers another renewal
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(spawn).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('does not throw if spawn fails synchronously', () => {
    const spawn = vi.fn().mockImplementation(() => {
      throw new Error('gog failed');
    });

    startWatchRenewal('user@gmail.com', spawn);

    expect(() => {
      vi.advanceTimersByTime(60 * 60 * 1000);
    }).not.toThrow();
  });

  it('does not throw if spawn rejects asynchronously', async () => {
    const spawn = vi.fn().mockRejectedValue(new Error('gog failed'));

    startWatchRenewal('user@gmail.com', spawn);
    vi.advanceTimersByTime(60 * 60 * 1000);

    // Flush the microtask queue so the rejected promise is handled
    await vi.advanceTimersByTimeAsync(0);

    expect(spawn).toHaveBeenCalledOnce();
  });

  it('stopWatchRenewal prevents the initial spawn', () => {
    const spawn = vi.fn();
    startWatchRenewal('user@gmail.com', spawn);
    stopWatchRenewal();

    vi.advanceTimersByTime(60 * 60 * 1000 + 24 * 60 * 60 * 1000);

    expect(spawn).not.toHaveBeenCalled();
  });

  it('double-start does not leak timers', () => {
    const spawn = vi.fn();
    startWatchRenewal('user@gmail.com', spawn);
    startWatchRenewal('user@gmail.com', spawn);

    vi.advanceTimersByTime(60 * 60 * 1000);

    // Should only fire once (second start cancels the first)
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('stopWatchRenewal cancels the repeating interval', () => {
    const spawn = vi.fn();
    startWatchRenewal('user@gmail.com', spawn);

    // Trigger initial renewal
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(spawn).toHaveBeenCalledTimes(1);

    stopWatchRenewal();

    // Advance far beyond where next interval would fire
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
