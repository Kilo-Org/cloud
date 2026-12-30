import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import { readTrpcErrorEnvelopeField } from '@kilocode/app-shared/control-plane';
import {
  awsAccessPortalLink,
  awsAccessPortalRoleName,
  awsAccessPortalStartUrl,
} from '@/lib/byoc/aws-access-portal';
import type { AwsAccessPortal } from './AwsAccessPortalFields';

/** The four stages of the AWS setup: account, sign-in, stack launch and connection check. */
export type AwsSetupStep = 1 | 2 | 3 | 4;

/** How the user signs in to AWS before launching the stack. */
export type AwsSignInMode = 'portal' | 'console';

/**
 * A saved draft opens where the user can act next. While AWS creates the stack, after checks
 * started, or after a failed or expired check, that is the Connect step. Otherwise the user picks
 * the sign-in method first.
 * Kilo cannot check a draft while AWS compute is disabled, so it opens the Connect step too.
 */
export function pendingSetupStep(input: {
  enrolled: boolean;
  stackInProgress: boolean;
  checksStarted: boolean;
  checkFailed: boolean;
  pollExpired: boolean;
}): AwsSetupStep {
  if (!input.enrolled) return 4;
  return input.stackInProgress || input.checksStarted || input.checkFailed || input.pollExpired
    ? 4
    : 2;
}

/**
 * The step a pending draft shows when the user has not picked one. The remembered waiting reason
 * keeps Connect open while a poll is pending, because the live validate data has no reason then.
 * The remembered check start keeps Connect open after a launch, before the first result.
 */
export function draftStep(input: {
  selected: AwsSetupStep | null;
  enrolled: boolean;
  lastWaitingReason: string | null;
  checksStarted: boolean;
  checkFailed: boolean;
  pollExpired: boolean;
}): AwsSetupStep {
  if (input.selected !== null) return input.selected;
  return pendingSetupStep({
    enrolled: input.enrolled,
    stackInProgress: input.lastWaitingReason === 'stack_in_progress',
    checksStarted: input.checksStarted,
    checkFailed: input.checkFailed,
    pollExpired: input.pollExpired,
  });
}

/**
 * A check that fails because Kilo's own AWS setup path is unavailable can pass on a later poll.
 * Only the pending-draft check carries the setup service's `byoc_aws_setup_unavailable` code as
 * `upstreamCode`; every other failure, including a `SERVICE_UNAVAILABLE` from missing
 * configuration, transport or an unparsable answer, needs the customer to act or a reload, so it
 * stops the poll and shows its message.
 */
export function isRetryableCheckFailure(error: unknown): boolean {
  return readTrpcErrorEnvelopeField(error, 'upstreamCode') === AWS_SETUP_UNAVAILABLE_CODE;
}

/** Portal sign-in needs the portal URL and role name that build the console shortcut. */
export function canContinueToLaunch(input: {
  mode: AwsSignInMode | null;
  portal: AwsAccessPortal;
}): boolean {
  if (input.mode === 'console') return true;
  if (input.mode !== 'portal') return false;
  return (
    awsAccessPortalStartUrl(input.portal.portalUrl) !== null &&
    awsAccessPortalRoleName(input.portal.roleName) !== null
  );
}

/**
 * The SSO shortcut only applies when the user chose portal sign-in. Saved portal values must not
 * redirect a user who chose the AWS Console, so the mode decides before the stored values.
 */
export function portalLaunchUrlFor(input: {
  mode: AwsSignInMode | null;
  portal: AwsAccessPortal;
  launch?: { accountId: string; launchUrl: string };
}): string | null {
  if (input.mode !== 'portal' || !input.launch) return null;
  return awsAccessPortalLink({
    ...input.portal,
    accountId: input.launch.accountId,
    destination: input.launch.launchUrl,
  });
}

/**
 * Every route into Launch passes the sign-in choice first, including the progress track and
 * "Re-open AWS link". Without it a jump to Launch would expose the direct AWS link, which uses the
 * browser's current AWS session. Other steps stay reachable, so Connect and its retry keep working.
 */
export function stepAfterNavigation(
  next: AwsSetupStep,
  signIn: { mode: AwsSignInMode | null; portal: AwsAccessPortal }
): AwsSetupStep {
  if (next !== 3) return next;
  return canContinueToLaunch(signIn) ? 3 : 2;
}
