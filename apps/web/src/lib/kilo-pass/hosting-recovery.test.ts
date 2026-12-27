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
