import {
  getUserFromSessionForCredentialIssuance,
  getUserFromSessionForCredentialIssuanceOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { PageLayout } from '@/components/PageLayout';
import { ConnectedAppsCard } from '@/components/profile/ConnectedAppsCard';
import { LoginMethodsWrapper } from '@/components/profile/LoginMethodsWrapper';
import { utsConnectedAppsUrl } from '@/lib/auth/uts-apps-url';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';

export default async function AccountsPage() {
  // One read answers both the account and the credential card's session facts. A request without
  // a session keeps the redirect that helper owns (bearer, retired cookie, blocked or absent).
  const auth = await getUserFromSessionForCredentialIssuance();
  const user =
    auth.user ?? (await getUserFromSessionForCredentialIssuanceOrRedirect('/users/sign_in'));
  // A failed auth read must not answer for the session: only a resolved user's own auth does, so
  // a fallback-recovered user gets a fresh reference instead of a null one.
  const sessionRef = await getCredentialCardReference(user.id, auth.user ? auth : undefined);
  const connectedAppsUrl = utsConnectedAppsUrl(user.id);

  return (
    <PageLayout
      title="Connected Accounts"
      subtitle="Manage your primary email and connected authentication providers"
    >
      <div className="space-y-6">
        <LoginMethodsWrapper
          primaryEmail={user.google_user_email}
          sessionRef={sessionRef}
          callbackPath="/connected-accounts"
        />
        {connectedAppsUrl !== null ? (
          <div className="grid gap-6 lg:grid-cols-2">
            <ConnectedAppsCard appsUrl={connectedAppsUrl} />
          </div>
        ) : null}
      </div>
    </PageLayout>
  );
}
