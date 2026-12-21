import 'server-only';

import { captureException } from '@sentry/nextjs';
import { eq } from 'drizzle-orm';
import { organizations, type User } from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { AUTH_PROVIDER_DISPLAY_NAMES } from '@kilocode/web-shared/lib/auth/constants';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import {
  resolveSsoAuthorityForDomain,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  recordAdminAction,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type { SignInMethodChangeRefusal } from '@/lib/auth/sign-in-method-change-codes';

export type SignInMethodChange = 'link' | 'unlink';

async function ssoAuthorityForUser(user: Pick<User, 'google_user_email'>) {
  const domain = getLowerDomainFromEmail(user.google_user_email);
  return domain ? resolveSsoAuthorityForDomain(domain) : null;
}

async function organizationAllowsNonSsoSignInMethods(organizationId: string): Promise<boolean> {
  const organization = await db.query.organizations.findFirst({
    where: eq(organizations.id, organizationId),
    columns: { settings: true },
  });
  return organization?.settings.allow_non_sso_sign_in_methods === true;
}

/**
 * Whether the account may gain a sign-in method that is not its SSO. An
 * account whose domain requires SSO may not, unless the organization that
 * owns the domain allows it. A domain whose SSO authority is misconfigured
 * refuses.
 *
 * The OpenAI link is the exception: it connects the person's ChatGPT plan for
 * BYOK. Sign-in still resolves the account's primary email domain and sends
 * an SSO domain to SSO, so the link adds no way into the account.
 */
async function linkAllowedBySsoPolicy(
  authority: SsoDomainAuthority | null,
  provider: AuthProviderId
): Promise<boolean> {
  if (!authority || authority.status === 'not_required') return true;
  if (authority.status === 'misconfigured') return false;
  if (provider === 'openai') return true;
  return organizationAllowsNonSsoSignInMethods(authority.sourceOrganizationId);
}

export type SignInMethodChangeAuthorization = {
  refusal: SignInMethodChangeRefusal | null;
  ssoAuthority: SsoDomainAuthority | null;
};

/**
 * Decides whether the SSO policy allows a sign-in method change. A link for
 * an account whose domain requires SSO needs the organization to allow other
 * methods. A domain whose SSO authority is misconfigured refuses every change.
 * The proof of the person is the emailed code, which the caller checks.
 *
 * Returns the refusal (or null when the change may go ahead) together with the
 * resolved SSO authority, so the audit record can reuse the same snapshot.
 */
export async function authorizeSignInMethodChange(params: {
  user: Pick<User, 'google_user_email'>;
  change: SignInMethodChange;
  provider: AuthProviderId;
}): Promise<SignInMethodChangeAuthorization> {
  const authority = await ssoAuthorityForUser(params.user);
  if (authority?.status === 'misconfigured') {
    return { refusal: 'ssoLinkNotAllowed', ssoAuthority: authority };
  }
  if (params.change === 'link' && !(await linkAllowedBySsoPolicy(authority, params.provider))) {
    return { refusal: 'ssoLinkNotAllowed', ssoAuthority: authority };
  }
  return { refusal: null, ssoAuthority: authority };
}

/**
 * Records a sign-in method change in the audit logs. Every change writes an
 * `auth_audit_logs` row; a platform admin's change also goes to the admin
 * action log, and a change on an account whose domain requires SSO also goes
 * to that organization's audit log. Provider account addresses are never
 * recorded.
 *
 * The change has already happened, so a failed write is reported and never
 * thrown.
 */
export async function recordSignInMethodChange(params: {
  user: Pick<User, 'id' | 'google_user_email' | 'google_user_name' | 'is_admin' | 'is_super_admin'>;
  change: SignInMethodChange;
  provider: AuthProviderId;
  request?: { ip?: string | null; route?: string };
  /**
   * The SSO authority resolved while authorizing this change in the same
   * request. `undefined` falls back to a lookup; `null` means resolved with no
   * domain authority and must not trigger another lookup.
   */
  ssoAuthority?: SsoDomainAuthority | null;
}): Promise<void> {
  const { user, change, provider } = params;
  const providerName = AUTH_PROVIDER_DISPLAY_NAMES[provider];
  try {
    await recordAuthEvent(
      { ip: params.request?.ip ?? null, route: params.request?.route ?? null },
      {
        action: change === 'link' ? 'auth.sign_in_method.link' : 'auth.sign_in_method.unlink',
        outcome: 'success',
        userId: user.id,
        method: provider,
        email: user.google_user_email,
      }
    );

    if (user.is_admin) {
      await recordAdminAction(
        {
          user,
          authViaToken: false,
          ip: params.request?.ip ?? null,
          auditRoute: params.request?.route,
        },
        {
          action: change === 'link' ? 'admin.sign_in_method.link' : 'admin.sign_in_method.unlink',
          target: userActionTarget(user.id),
          message:
            change === 'link'
              ? `Linked a ${providerName} sign-in method`
              : `Unlinked a ${providerName} sign-in method`,
          metadata: { provider },
        }
      );
    }

    const authority =
      params.ssoAuthority === undefined ? await ssoAuthorityForUser(user) : params.ssoAuthority;
    if (authority?.status === 'required') {
      await createAuditLog({
        action:
          change === 'link'
            ? 'organization.user.link_sign_in_method'
            : 'organization.user.unlink_sign_in_method',
        actor_id: user.id,
        actor_email: user.google_user_email,
        actor_name: user.google_user_name,
        organization_id: authority.sourceOrganizationId,
        message:
          change === 'link'
            ? `User linked a ${providerName} sign-in method`
            : `User unlinked a ${providerName} sign-in method`,
      });
    }
  } catch (error) {
    captureException(error, {
      tags: { operation: 'sign_in_method_change_audit' },
      extra: { change, provider },
    });
  }
}
