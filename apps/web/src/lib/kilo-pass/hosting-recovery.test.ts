import {
  KILO_PASS_HOSTING_RECOVERY_ACTION_REQUIRED_REASONS,
  KILO_PASS_HOSTING_RECOVERY_RETRYABLE_REASONS,
  getKiloPassHostingRecoveryCopy,
  isKiloPassHostingRecoveryRetryableReason,
  type KiloPassHostingRecoveryReason,
} from './hosting-recovery';

const ALL_REASONS: KiloPassHostingRecoveryReason[] = [
  'credits_not_settled',
  'enrollment_failed',
  'invalid_intent',
  'stale_intent',
  'missing_instance',
  'destroyed_instance',
  'requires_reprovision',
  'signup_unavailable',
  'hosting_ended',
  'insufficient_credits',
  'expired_commit',
  'unexpected_error',
];

describe('Kilo Pass hosting recovery', () => {
  it('partitions all recovery reasons into disjoint retryable and action-required groups', () => {
    expect(ALL_REASONS).toHaveLength(12);
    expect([...KILO_PASS_HOSTING_RECOVERY_RETRYABLE_REASONS]).toEqual([
      'credits_not_settled',
      'enrollment_failed',
    ]);
    expect([...KILO_PASS_HOSTING_RECOVERY_ACTION_REQUIRED_REASONS]).toHaveLength(10);

    const combined = [
      ...KILO_PASS_HOSTING_RECOVERY_RETRYABLE_REASONS,
      ...KILO_PASS_HOSTING_RECOVERY_ACTION_REQUIRED_REASONS,
    ];
    expect(new Set(combined).size).toBe(combined.length);
    expect(new Set(combined)).toEqual(new Set(ALL_REASONS));
  });

  it.each(
    ALL_REASONS.map(
      reason =>
        [
          reason,
          (KILO_PASS_HOSTING_RECOVERY_RETRYABLE_REASONS as readonly string[]).includes(reason),
        ] as const
    )
  )('derives canRetry for %s from retryable group membership', (reason, expectedCanRetry) => {
    expect(isKiloPassHostingRecoveryRetryableReason(reason)).toBe(expectedCanRetry);
    expect(getKiloPassHostingRecoveryCopy(reason).canRetry).toBe(expectedCanRetry);
  });

  it.each([
    ['credits_not_settled', true, null, null, false],
    ['enrollment_failed', true, '/claw/subscription', 'Choose hosting plan', true],
    ['requires_reprovision', false, null, null, true],
    ['signup_unavailable', false, '/profile', 'Go to profile', false],
    ['hosting_ended', false, '/profile', 'Go to profile', false],
    ['missing_instance', false, null, null, true],
    ['destroyed_instance', false, null, null, true],
    ['stale_intent', false, '/claw/subscription', 'Choose hosting plan', true],
    ['invalid_intent', false, '/claw/subscription', 'Choose hosting plan', true],
    ['insufficient_credits', false, '/claw/subscription', 'Review hosting options', true],
    ['expired_commit', false, '/claw/subscription', 'Choose Standard hosting', false],
    ['unexpected_error', false, null, null, true],
  ] as const)(
    'maps %s to the correct recovery copy policy',
    (reason, canRetry, destination, destinationLabel, showSupport) => {
      expect(getKiloPassHostingRecoveryCopy(reason)).toMatchObject({
        canRetry,
        destination,
        destinationLabel,
        showSupport,
      });
    }
  );

  it('returns complete recovery copy for each reason', () => {
    for (const reason of ALL_REASONS) {
      const copy = getKiloPassHostingRecoveryCopy(reason);
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.description.length).toBeGreaterThan(0);
      expect(copy).toHaveProperty('destination');
      expect(copy).toHaveProperty('destinationLabel');
      expect(copy).toHaveProperty('showSupport');
    }
  });
});
