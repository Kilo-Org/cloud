import type { User } from '@kilocode/db/schema';
import { readAuthOptions } from '@/lib/user/next-auth-options';
import {
  getBrowserSignInOrRedirect,
  getUserFromAuthOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { hasScopedBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { headers } from 'next/headers';
import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
  type InvitationAuthenticationContext,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { ensureHasValidStytch } from '@/lib/user';
import { InviteSignOutButton } from './InviteSignOutButton';

type AcceptInvitePageProps = {
  params: Promise<{ token: string }>;
};

/**
 * The account accepting the invitation and how its browser session signed in. Where UTS browser
 * sessions are on, one read of the browser session answers both, so a bearer credential, another
 * cookie of the browser or a later read never speaks for the account; a session that read could
 * not check is the retry page, never an acceptance without provenance.
 */
async function invitationSignIn(
  signInUrl: string
): Promise<{ user: User; authentication: InvitationAuthenticationContext }> {
  if (
    utsBrowserSessionEnvironment() !== null ||
    hasScopedBrowserAuthority((await headers()).get('cookie'))
  ) {
    const { user, authProvider, ssoSourceOrganizationId } =
      await getBrowserSignInOrRedirect(signInUrl);
    return { user, authentication: { provider: authProvider, ssoSourceOrganizationId } };
  }
  const user = await getUserFromAuthOrRedirect(signInUrl);
  const session = await getServerSession(await readAuthOptions());
  return {
    user,
    authentication: {
      provider: session?.authProvider,
      ssoSourceOrganizationId: session?.ssoSourceOrganizationId,
    },
  };
}

export default async function AcceptInvitePage({ params }: AcceptInvitePageProps) {
  const { token } = await params;
  const callbackPath = `/users/accept-invite/${encodeURIComponent(token)}`;
  const { user, authentication } = await invitationSignIn(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );

  const result = await acceptOrganizationInvite(user.id, token, authentication);

  if (result.success) {
    // we need to set user to be styched if they're not so they don't get styched since they were invited to an org
    await ensureHasValidStytch(user.id);
    // now that the user has signed up (or in) redirect to the standard after sign up page
    // for possible stitch validation etc
    const redirectTo = `/organizations/${result.organizationId}`;
    redirect(redirectTo);
  }

  const requiresSso = result.error === ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED;

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="max-w-md rounded-lg border border-red-200 bg-red-50 p-6 text-center">
        <h1 className="mb-2 text-lg font-semibold text-red-800">
          {requiresSso ? 'Organization SSO required' : 'Invitation Error'}
        </h1>
        <p className="text-red-600">
          {requiresSso
            ? 'Sign out and sign in through your organization SSO to accept this invitation.'
            : 'Unable to find or process the invitation. It may have expired or already been used.'}
        </p>
        <InviteSignOutButton callbackPath={callbackPath} requireSso={requiresSso} />
      </div>
    </div>
  );
}
