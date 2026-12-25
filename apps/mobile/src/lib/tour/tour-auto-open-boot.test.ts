import { beforeEach, describe, expect, it, vi } from 'vitest';

// The launch-account binding is module state, so each case starts from a fresh
// module to model one cold boot.
describe('tour auto-open launch account binding', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('binds to the first account seen and keeps the same account', async () => {
    const { claimTourAutoOpenAttempt, getTourAutoOpenAttemptUserId } =
      await import('./tour-auto-open-boot');

    expect(getTourAutoOpenAttemptUserId()).toBeNull();
    expect(claimTourAutoOpenAttempt('launch-user')).toBe(true);
    expect(getTourAutoOpenAttemptUserId()).toBe('launch-user');
    // A later render or sign-in of the launch account still owns the attempt.
    expect(claimTourAutoOpenAttempt('launch-user')).toBe(true);
  });

  it('rejects a later account, so a warm switch cannot inherit the attempt', async () => {
    const { claimTourAutoOpenAttempt, getTourAutoOpenAttemptUserId } =
      await import('./tour-auto-open-boot');

    expect(claimTourAutoOpenAttempt('launch-user')).toBe(true);
    expect(claimTourAutoOpenAttempt('other-user')).toBe(false);
    // A rejection must not rebind, or the next render could open for the
    // switched-in account.
    expect(claimTourAutoOpenAttempt('other-user')).toBe(false);
    expect(getTourAutoOpenAttemptUserId()).toBe('launch-user');
    expect(claimTourAutoOpenAttempt('launch-user')).toBe(true);
  });
});
