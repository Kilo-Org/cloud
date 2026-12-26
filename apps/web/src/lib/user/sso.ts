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
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { lookupWorkosConnection } from '@/lib/organizations/workos-authority';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';

function normalizedDomainFromSignInEmail(email: string): string | null {
  if (/\s/.test(email)) return null;
  const parts = email.split('@');
  if (parts.length !== 2) return null;
  const [localPart, rawDomain] = parts;
  if (!localPart || !rawDomain) return null;
  return normalizeSsoDomain(rawDomain);
}

/**
 * Proves a WorkOS profile belongs to the organization its email domain maps
 * to: the profile's WorkOS organization must be that domain's WorkOS
 * organization, and its connection must belong to that organization live.
 * Another tenant's IdP can assert the same mailbox, so settlement never
 * binds to the asserted address alone.
 *
 * Returns the local organization id the WorkOS organization links to.
 *
 * Both ids are always required and verified strictly: a parked legacy proof
 * restores them from its provenance receipt before settlement, so no caller
 * settles an id-less WorkOS continuation. There is no preverified escape
 * hatch — without the exact organization and connection, the same org and
 * connection cannot be rechecked live at settlement.
 */
export async function verifyWorkOsSignInAuthority(
  args: Pick<CreateOrUpdateUserArgs, 'google_user_email' | 'organization_id' | 'connection_id'>
): Promise<{ organizationId: string; workOSOrganizationId: string }> {
  const userDomain = normalizedDomainFromSignInEmail(args.google_user_email);
  if (!userDomain) {
    throw new Error('Invalid email address ' + args.google_user_email);
  }
  const rawUserDomain = args.google_user_email
    .slice(args.google_user_email.lastIndexOf('@') + 1)
    .toLowerCase();

  // Both lookups depend only on the email domain. Start the authority lookup
  // alongside the WorkOS request so the happy path overlaps them, but attach
  // its rejection handler immediately and await it only after the WorkOS
  // checks so a failed sign-in does not wait on an unneeded query and a
  // rejection is never left unhandled.
  const authorityResult = resolveSsoAuthorityForDomain(rawUserDomain).then(
    authority => ({ status: 'fulfilled' as const, value: authority }),
    reason => ({ status: 'rejected' as const, reason })
  );
  const orgs = await getWorkOsClient().then(client =>
    client.organizations.listOrganizations({
      domains: [userDomain],
    })
  );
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

  const authoritySettled = await authorityResult;
  if (authoritySettled.status === 'rejected') {
    throw authoritySettled.reason;
  }
  const authority = authoritySettled.value;
  if (
    authority.status !== 'required' ||
    authority.sourceOrganizationId !== orgExternalId ||
    (authority.workosOrganizationId !== null && authority.workosOrganizationId !== workOSOrg.id)
  ) {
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
  if (
    !connectionAuthority ||
    connectionAuthority.id !== workOSOrg.id ||
    !connectionAuthority.connectionIds.includes(args.connection_id) ||
    !connectionAuthority.verifiedDomains.includes(userDomain)
  ) {
    throw new Error('SSO sign-in connection does not belong to the domain organization');
  }

  return { organizationId: orgExternalId, workOSOrganizationId: workOSOrg.id };
}

async function processSSOInternal(
  args: CreateOrUpdateUserArgs,
  requestHeaders?: Headers,
  affiliateTrackingId?: string | null,
  trackingContext?: CreateOrUpdateUserTrackingContext,
  invitationToken?: string
): Promise<string | true> {
  if (args.provider !== 'workos') {
    throw new Error('Only SSO logins supported');
  }
  const { organizationId: orgExternalId, workOSOrganizationId } =
    await verifyWorkOsSignInAuthority(args);

  const kiloOrg = await getOrganizationById(orgExternalId);
  if (!kiloOrg) {
    throw new Error(
      `No local organization found for WorkOS organization ${workOSOrganizationId} (${orgExternalId})`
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
    afterJoin: async tx => {
      await createAuditLog({
        action: 'organization.sso.auto_provision',
        actor_email: savedUser.google_user_email,
        actor_id: savedUser.id,
        actor_name: savedUser.google_user_name,
        message: `User joined organization via SSO`,
        organization_id: kiloOrg.id,
        tx,
      });
    },
  });
  const recordLoginAuditLog = () =>
    createAuditLog({
      action: 'organization.user.login',
      actor_email: savedUser.google_user_email,
      actor_id: savedUser.id,
      actor_name: savedUser.google_user_name,
      message: `User logged in via SSO`,
      organization_id: kiloOrg.id,
    });

  if (added) {
    // Settle every follow-up before reporting a failure: provisioning has
    // already succeeded, so returning early would leave writes and emails in
    // flight and a retry would skip them because the membership already
    // exists.
    const results = await Promise.allSettled([
      // Users who join through SSO should not be asked how they heard about Kilo.
      skipCustomerSourceSurveyForOrgJoin(savedUser.id),
      // get all owners for org and send email to all owners
      getOrganizationMembers(kiloOrg.id).then(async members => {
        const emailResults = await Promise.allSettled(
          members
            .filter(m => m.role === 'owner')
            .map(owner =>
              sendOrgSSOUserJoinedEmail(owner.email, {
                new_user_email: savedUser.google_user_email,
                organizationId: kiloOrg.id,
              })
            )
        );
        const failure = emailResults.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        if (failure) {
          throw failure.reason;
        }
      }),
    ]);
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failure) {
      throw failure.reason;
    }
  }
  // Recorded only after auto-provisioning succeeds and its audit entry has
  // settled, so audit readers observe a deterministic order.
  await recordLoginAuditLog();

  return true;
}

export async function processSSOUserLogin(
  args: CreateOrUpdateUserArgs,
  requestHeaders?: Headers,
  affiliateTrackingId?: string | null,
  trackingContext?: CreateOrUpdateUserTrackingContext,
  invitationToken?: string
) {
  try {
    return await processSSOInternal(
      args,
      requestHeaders,
      affiliateTrackingId,
      trackingContext,
      invitationToken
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
