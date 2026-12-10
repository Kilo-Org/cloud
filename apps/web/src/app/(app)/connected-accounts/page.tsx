import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { PageLayout } from '@/components/PageLayout';
import { ConnectedAppsCard } from '@/components/profile/ConnectedAppsCard';
import { LoginMethodsWrapper } from '@/components/profile/LoginMethodsWrapper';
import { utsConnectedAppsUrl } from '@/lib/auth/uts-apps-url';
import { getCredentialCardReference } from '@kilocode/web-shared/lib/uts-bff/credential-management';

export default async function AccountsPage() {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');
  const sessionRef = await getCredentialCardReference(user.id);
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
