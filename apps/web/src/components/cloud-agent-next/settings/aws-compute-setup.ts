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
 * A saved draft opens where the user can act next. While AWS creates the stack, or after a failed
 * or expired check, that is the Connect step. Otherwise the user picks the sign-in method first.
 * Kilo cannot check a draft while AWS compute is disabled, so it opens the Connect step too.
 */
export function pendingSetupStep(input: {
  enrolled: boolean;
  stackInProgress: boolean;
  checkFailed: boolean;
  pollExpired: boolean;
}): AwsSetupStep {
  if (!input.enrolled) return 4;
  return input.stackInProgress || input.checkFailed || input.pollExpired ? 4 : 2;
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
