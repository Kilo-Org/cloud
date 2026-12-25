/**
 * Shared Kilo Pass hosting recovery reason contract.
 *
 * Intentionally dependency-free so tRPC routers and client components can both
 * import it without pulling server-only or client-only modules into the bundle.
 */

export const KILO_PASS_HOSTING_RETRYABLE_REASONS = [
  'credits_not_settled',
  'enrollment_failed',
] as const;

export const KILO_PASS_HOSTING_ACTION_REQUIRED_REASONS = [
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
] as const;

export type KiloPassHostingRetryableReason = (typeof KILO_PASS_HOSTING_RETRYABLE_REASONS)[number];

export type KiloPassHostingActionRequiredReason =
  (typeof KILO_PASS_HOSTING_ACTION_REQUIRED_REASONS)[number];

export type KiloPassHostingRecoveryReason =
  | KiloPassHostingRetryableReason
  | KiloPassHostingActionRequiredReason;

export function isKiloPassHostingRecoveryRetryable(reason: KiloPassHostingRecoveryReason): boolean {
  return (KILO_PASS_HOSTING_RETRYABLE_REASONS as readonly string[]).includes(reason);
}

export type KiloPassHostingRecoveryCopy = {
  title: string;
  description: string;
  destination: string | null;
  destinationLabel: string | null;
  canRetry: boolean;
  showSupport: boolean;
};

export function getKiloPassHostingRecoveryCopy(
  reason: KiloPassHostingRecoveryReason
): KiloPassHostingRecoveryCopy {
  const canRetry = isKiloPassHostingRecoveryRetryable(reason);
  switch (reason) {
    case 'credits_not_settled':
      return {
        title: 'Hosting credits are still processing',
        description:
          'Your Kilo Pass payment is complete, but hosting credits are not ready yet. Retry credit-funded activation shortly.',
        destination: null,
        destinationLabel: null,
        canRetry,
        showSupport: false,
      };
    case 'enrollment_failed':
      return {
        title: 'Credit-funded hosting needs attention',
        description:
          'Your credits are ready, but hosting activation did not finish. Retry credit-funded activation or choose a hosting plan.',
        destination: '/claw/subscription',
        destinationLabel: 'Choose hosting plan',
        canRetry,
        showSupport: true,
      };
    case 'requires_reprovision':
      return {
        title: 'Reprovision before activating hosting',
        description:
          'Your Kilo Pass credits are ready. Your previous KiloClaw billing history must remain unchanged, so support must help provision a fresh KiloClaw before hosting can use those credits.',
        destination: null,
        destinationLabel: null,
        canRetry,
        showSupport: true,
      };
    case 'signup_unavailable':
      return {
        title: 'New KiloClaw instances are unavailable',
        description:
          'Your Kilo Pass credits are ready, but a current KiloClaw subscription is required to provision an instance.',
        destination: '/profile',
        destinationLabel: 'Go to profile',
        canRetry,
        showSupport: false,
      };
    case 'hosting_ended':
      return {
        title: 'KiloClaw hosting is no longer available',
        description: 'KiloClaw hosting was not activated. Your Kilo Pass credits remain available.',
        destination: '/profile',
        destinationLabel: 'Go to profile',
        canRetry,
        showSupport: false,
      };
    case 'missing_instance':
      return {
        title: 'Provision KiloClaw before activating hosting',
        description:
          'Your Kilo Pass credits are ready, but no KiloClaw instance is available for hosting. Contact support to provision one without risking billing history.',
        destination: null,
        destinationLabel: null,
        canRetry,
        showSupport: true,
      };
    case 'destroyed_instance':
      return {
        title: 'Reprovision before activating hosting',
        description:
          'Your Kilo Pass credits are ready, but the selected KiloClaw was destroyed. Contact support to provision a fresh KiloClaw before hosting uses those credits.',
        destination: null,
        destinationLabel: null,
        canRetry,
        showSupport: true,
      };
    case 'stale_intent':
      return {
        title: 'Choose hosting again',
        description:
          'Your Kilo Pass credits are ready, but the saved hosting selection no longer matches current billing state. Start a fresh credit-funded selection.',
        destination: '/claw/subscription',
        destinationLabel: 'Choose hosting plan',
        canRetry,
        showSupport: true,
      };
    case 'invalid_intent':
      return {
        title: 'Choose hosting manually',
        description:
          'Your Kilo Pass credits are ready, but the saved hosting selection cannot be used. Choose a hosting plan from KiloClaw.',
        destination: '/claw/subscription',
        destinationLabel: 'Choose hosting plan',
        canRetry,
        showSupport: true,
      };
    case 'insufficient_credits':
      return {
        title: 'Review hosting options',
        description:
          'Your current credit balance no longer covers the selected hosting plan. Review available credit-funded hosting options.',
        destination: '/claw/subscription',
        destinationLabel: 'Review hosting options',
        canRetry,
        showSupport: true,
      };
    case 'expired_commit':
      return {
        title: 'Kilo Pass credits are ready',
        description:
          'Commit hosting is no longer available. Choose Standard and fund hosting from your credit balance.',
        destination: '/claw/subscription',
        destinationLabel: 'Choose Standard hosting',
        canRetry,
        showSupport: false,
      };
    case 'unexpected_error':
      return {
        title: 'Hosting activation needs support',
        description:
          'Your Kilo Pass credits are ready, but hosting activation could not be confirmed. Your credits remain available.',
        destination: null,
        destinationLabel: null,
        canRetry,
        showSupport: true,
      };
  }
}
