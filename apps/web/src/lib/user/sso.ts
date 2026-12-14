import type { CreateOrUpdateUserArgs, CreateOrUpdateUserTrackingContext } from '@/lib/user';
import { createOrUpdateUser } from '@/lib/user';
import { getWorkOsClient } from '@/lib/workos';
import 'server-only';
import { captureException } from '@sentry/nextjs';
import {
  addSsoUserToOrganization,
  getOrganizationById,
  getOrganizationMembers,
  skipCustomerSourceSurveyForOrgJoin,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { sendOrgSSOUserJoinedEmail } from '@kilocode/web-shared/lib/email';
import { SSO_SIGNIN_PATH } from '@kilocode/web-shared/lib/auth/constants';
import { authFailureRedirectUrl } from '@/lib/auth/redirect-urls';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { lookupWorkosConnection } from '@/lib/organizations/workos-authority';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';

/**
 * Proves a WorkOS profile belongs to the organization its email domain maps
 * to: the profile's WorkOS organization must be that domain's WorkOS
 * organization, and its connection must belong to that organization live.
 * Another tenant's IdP can assert the same mailbox, so settlement never
 * binds to the asserted address alone.
 *
 * Returns the local organization id the WorkOS organization links to.
 *
 * `allowPreverifiedParkedProof` is the Step-1 expand-and-contract release
 * valve: a proof parked before the organization and connection ids were
 * persisted carries neither, but the callback verified them live before
 * parking. With it, absent ids settle on the domain's active SSO authority
 * alone; exactly one present id is still refused, and present ids are
 * always verified strictly. Step 2 persists the ids and removes this path.
 */
export async function verifyWorkOsSignInAuthority(
  args: Pick<CreateOrUpdateUserArgs, 'google_user_email' | 'organization_id' | 'connection_id'>,
  options: { allowPreverifiedParkedProof?: boolean } = {}
): Promise<{ organizationId: string; workOSOrganizationId: string | null }> {
  const userDomain = args.google_user_email.split('@').pop();
  if (!userDomain) {
    throw new Error('Invalid email address ' + args.google_user_email);
  }

  if (options.allowPreverifiedParkedProof && !args.organization_id && !args.connection_id) {
    const authority = await resolveSsoAuthorityForDomain(userDomain);
    if (authority.status !== 'required') {
      throw new Error(
        `WorkOS organization does not match the active SSO authority for ${userDomain}`
      );
    }
    return { organizationId: authority.sourceOrganizationId, workOSOrganizationId: null };
  }

  const orgs = await (
    await getWorkOsClient()
  ).organizations.listOrganizations({
    domains: [userDomain],
  });
  if (!orgs.data.length) {
    throw new Error(`No organization found for domain: ${userDomain}`);
  }
  if (orgs.data.length > 1) {
    throw new Error(`Multiple organizations found for domain: ${userDomain}`);
  }
  const workOSOrg = orgs.data[0];
  const orgExternalId = workOSOrg.externalId;

  if (!orgExternalId) {
    throw new Error(
      `Organization ${workOSOrg.name} (${workOSOrg.id}) is not linked to a local organization (missing external_id)`
    );
  }

  const authority = await resolveSsoAuthorityForDomain(userDomain);
  if (authority.status !== 'required' || authority.sourceOrganizationId !== orgExternalId) {
    throw new Error(
      `WorkOS organization does not match the active SSO authority for ${userDomain}`
    );
  }

  if (!args.organization_id || args.organization_id !== workOSOrg.id) {
    throw new Error('SSO sign-in organization does not match the domain organization');
  }
  if (!args.connection_id) {
    throw new Error('SSO sign-in connection is missing');
  }
  const connectionAuthority = await lookupWorkosConnection(orgExternalId, args.connection_id).catch(
    () => null
  );
  if (!connectionAuthority || !connectionAuthority.connectionIds.includes(args.connection_id)) {
    throw new Error('SSO sign-in connection does not belong to the domain organization');
  }

  return { organizationId: orgExternalId, workOSOrganizationId: workOSOrg.id };
}

async function processSSOInternal(
  args: CreateOrUpdateUserArgs,
  requestHeaders?: Headers,
  affiliateTrackingId?: string | null,
  trackingContext?: CreateOrUpdateUserTrackingContext,
  invitationToken?: string,
  options: { allowPreverifiedParkedProof?: boolean } = {}
): Promise<string | true> {
  if (args.provider !== 'workos') {
    throw new Error('Only SSO logins supported');
  }
  // Direct sign-ins require the ids by default; only a Step-1 parked proof
  // that was verified before parking may omit them.
  const { organizationId: orgExternalId, workOSOrganizationId } = await verifyWorkOsSignInAuthority(
    args,
    options
  );

  const kiloOrg = await getOrganizationById(orgExternalId);
  if (!kiloOrg) {
    throw new Error(
      `No local organization found for WorkOS organization ${workOSOrganizationId ?? 'preverified parked proof'} (${orgExternalId})`
    );
  }

  const res = await createOrUpdateUser(
    args,
    undefined,
    true,
    requestHeaders,
    affiliateTrackingId,
    trackingContext
  );
  if (!res.success) {
    if (res.error === 'SIGNUP-STEP-UP') {
      return authFailureRedirectUrl(res.error, false, res.methods);
    }
    if (
      res.error === 'SIGNUP-RATE-LIMITED' ||
      res.error === 'SIGNUP-UNAVAILABLE' ||
      res.error === 'EMAIL-ALREADY-USED'
    ) {
      return `${SSO_SIGNIN_PATH}?error=${res.error}`;
    }
    throw new Error(res.error);
  }
  if (isBlockedAccount(res.user)) {
    throw new Error(
      `User is blocked${res.user.blocked_reason ? `: ${res.user.blocked_reason}` : ''}`
    );
  }

  const savedUser = res.user;
  // add user to organization since its been fully created
  const added = await addSsoUserToOrganization(kiloOrg.id, savedUser.id, {
    isNewUser: res.isNew,
    ...(invitationToken ? { invitationToken } : {}),
  });
  if (added) {
    // Users who join through SSO should not be asked how they heard about Kilo.
    await skipCustomerSourceSurveyForOrgJoin(savedUser.id);

    // get all owners for org
    const members = await getOrganizationMembers(kiloOrg.id);
    const owners = members.filter(m => m.role === 'owner');
    const ownerEmails = owners.map(o => o.email);
    // send email to all owners

    for (const email of ownerEmails) {
      await sendOrgSSOUserJoinedEmail(email, {
        new_user_email: savedUser.google_user_email,
        organizationId: kiloOrg.id,
      });
    }

    // create an audit log entry to track auto provisioning
    await createAuditLog({
      action: 'organization.sso.auto_provision',
      actor_email: savedUser.google_user_email,
      actor_id: savedUser.id,
      actor_name: savedUser.google_user_name,
      message: `User joined organization via SSO`,
      organization_id: kiloOrg.id,
    });
  }

  await createAuditLog({
    action: 'organization.user.login',
    actor_email: savedUser.google_user_email,
    actor_id: savedUser.id,
    actor_name: savedUser.google_user_name,
    message: `User logged in via SSO`,
    organization_id: kiloOrg.id,
  });

  return true;
}

export async function processSSOUserLogin(
  args: CreateOrUpdateUserArgs,
  requestHeaders?: Headers,
  affiliateTrackingId?: string | null,
  trackingContext?: CreateOrUpdateUserTrackingContext,
  invitationToken?: string,
  options: { allowPreverifiedParkedProof?: boolean } = {}
) {
  try {
    return await processSSOInternal(
      args,
      requestHeaders,
      affiliateTrackingId,
      trackingContext,
      invitationToken,
      options
    );
  } catch {
    // Fixed diagnostics only: the raw error and args carry the user's email,
    // name, and provider identity outside the sanitized audit path.
    console.error('Error processing SSO login');
    captureException(new Error('SSO login failed'), {
      tags: { source: 'sso-user', provider: args.provider },
    });
    return `${SSO_SIGNIN_PATH}?error=OAUTH_ERROR`;
  }
}
