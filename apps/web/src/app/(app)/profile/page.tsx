import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Wrench } from 'lucide-react';
import { Separator } from '@/components/ui/separator';
import ProfileCreditsCounter from '@/components/profile/ProfileCreditsCounter';
import ProfileExpiringCredits from '@/components/profile/ProfileExpiringCredits';
import { getCustomerInfo } from '@kilocode/web-shared/lib/customerInfo';
import { DevNukeAccountButton } from '@/components/dev/DevNukeAccountButton';
import { DevConsumeCreditsButton } from '@/components/dev/DevConsumeCreditsButton';
import { DevAddCreditsButton } from '@/components/dev/DevAddCreditsButton';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { getInitialAuthProvider, getOAuthDisplayNames } from '@/lib/user';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  openAiChatGptPersonalOwner,
  readOpenAiChatGptConnectionRow,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { ChatGptConnectBanner } from '@/components/chatgpt/ChatGptConnectBanner';
import { getExtensionUrl } from '@/components/auth/getExtensionUrl';
import { cookies } from 'next/headers';
import CreditPurchaseOptions from '@/components/payment/CreditPurchaseOptions';
import { MessageErrorBoundary } from '@/components/cloud-agent/MessageErrorBoundary';

import { AlertTriangle, Coins } from 'lucide-react';
import { SurveyCredits } from '@/components/SurveyCredits';
import { RedeemPromoCode } from '@/components/profile/RedeemPromoCode';
import { AutoTopUpToggle } from '@/components/payment/AutoTopUpToggle';
import { SupportCard } from '@/components/support/SupportCard';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import { PageLayout } from '@/components/PageLayout';
import { ProfileOrganizationsSection } from '@/components/profile/ProfileOrganizationsSection';
import { ProfileKiloPassSection } from '@/components/profile/ProfileKiloPassSection';
import { CreateKilocodeOrgButton } from '@/components/dev/CreateKilocodeOrgButton';
import { isFeatureFlagEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { UserProfileCard } from '@/components/profile/UserProfileCard';
import { getContributorChampionProfileBadgeForUser } from '@/lib/contributor-champions/service';
import { CustomRoutersCard } from '@/components/auto-routing/CustomRoutersCard';
import { AutoRoutingModeCard } from '@/components/auto-routing/AutoRoutingModeCard';
import { smartAppBannerItunes } from '@/lib/smart-app-banner';
import { DeleteAccountDialog } from '@/components/profile/DeleteAccountDialog';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { SignedInDevicesCard } from '@/components/auth/SignedInDevicesCard';
import {
  getCredentialCardReference,
  getSandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';

export const metadata = { itunes: smartAppBannerItunes('/profile') };

export default async function ProfilePage({ searchParams }: AppPageProps) {
  // One read answers the account, its redirect (bearer, retired cookie, blocked, absent or
  // unchecked session) and the credential card's session facts.
  const auth = await getUserFromSessionForCredentialIssuance({
    DANGEROUS_allowBlockedUsers: true,
  });
  const user = await userOrRedirect(auth, '/users/sign_in');
  const sessionRef = await getCredentialCardReference(user.id, auth);
  const sandboxAccess = await getSandboxCredentialAccess(user.id);
  // D54: released clients still read the legacy profile key, and a user needs self-service reset
  // to invalidate one that leaked. It stays available beside the UTS credential card.
  const legacyKiloToken = await generateApiToken(user, undefined, {
    expiresIn: TOKEN_EXPIRY.thirtyDays,
  });
  const params = await searchParams;
  const customerInfo = await getCustomerInfo(user, params);

  const oauthDisplayNames = await getOAuthDisplayNames(user.id);
  const githubOAuthDisplayName = oauthDisplayNames.get('github') ?? null;

  let shouldOfferChatGptConnect = false;
  if (!user.personal_account_disabled) {
    const initialAuthProvider = await getInitialAuthProvider(user.id);
    if (initialAuthProvider === 'openai') {
      const existingConnectionRow = await readOpenAiChatGptConnectionRow(
        db,
        openAiChatGptPersonalOwner(user.id)
      );
      shouldOfferChatGptConnect = existingConnectionRow === null;
    }
  }

  const isDevelopment = process.env.NODE_ENV === 'development';
  const isKiloPassUiEnabled =
    isDevelopment || (await isFeatureFlagEnabled('kilo-pass-ui', user.id));

  const { ideName, logoSrc } = getExtensionUrl(params, await cookies());
  const orgs = customerInfo.hasOrganizations ? await getUserOrganizationsWithSeats(user.id) : [];
  const contributorChampionBadge = await getContributorChampionProfileBadgeForUser({
    userId: user.id,
  });

  const remainingCreditsText = customerInfo.hasOrganizations
    ? 'Remaining Personal Credits'
    : 'Remaining Credits';
  return (
    // NOTE: When making changes to this structure, make sure to also update the structure in the loading.tsx file
    <PageLayout title="Profile">
      {shouldOfferChatGptConnect && <ChatGptConnectBanner />}
      <div className="flex w-full flex-col gap-4 lg:flex-row">
        <Card className="flex-1 rounded-xl shadow-sm">
          <CardContent className="p-6">
            <UserProfileCard
              name={user.google_user_name}
              email={user.google_user_email}
              imageUrl={user.google_user_image_url}
              linkedinUrl={user.linkedin_url ?? null}
              githubUrl={user.github_url ?? null}
              githubOAuthDisplayName={githubOAuthDisplayName}
              contributorChampionTier={contributorChampionBadge?.tier ?? null}
            />
          </CardContent>
        </Card>

        <Card className="flex-1 rounded-xl shadow-sm">
          <CardHeader className="pb-2">
            <CardTitle>{remainingCreditsText}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <ProfileCreditsCounter />
            <ProfileExpiringCredits />
          </CardContent>
        </Card>
      </div>

      {isKiloPassUiEnabled && <ProfileKiloPassSection />}

      <ProfileOrganizationsSection orgs={orgs} />

      <div className="flex w-full flex-col gap-4 xl:flex-row xl:items-stretch">
        <div className="flex-3">
          <MessageErrorBoundary>
            <CreditPurchaseOptions
              isFirstPurchase={!customerInfo.hasPaid}
              showOrganizationWarning={customerInfo.hasOrganizations}
            />
          </MessageErrorBoundary>
        </div>
      </div>

      <Card className="w-full text-left">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Coins className="h-5 w-5" />
            Automatic Top Up
          </CardTitle>
        </CardHeader>
        <CardContent>
          <AutoTopUpToggle />
        </CardContent>
      </Card>

      <AutoRoutingModeCard />

      <CustomRoutersCard />

      {params.source && (
        <SupportCard
          kiloToken={legacyKiloToken}
          ideName={ideName}
          logoSrc={logoSrc}
          isProminent={true}
          legacyApiKey
        />
      )}

      <SurveyCredits {...customerInfo} />

      <RedeemPromoCode />

      {!params.source && (
        <SupportCard
          kiloToken={legacyKiloToken}
          ideName={ideName}
          logoSrc={logoSrc}
          isProminent={false}
          legacyApiKey
        />
      )}

      <AccountCredentialsCard
        key={sessionRef ?? 'sign-in'}
        sessionRef={sessionRef}
        canSignIn={servesUtsBrowserSignIn()}
        sandboxAccess={sandboxAccess}
      />

      <SignedInDevicesCard
        key={`devices-${sessionRef ?? 'sign-in'}`}
        sessionRef={sessionRef}
        canSignIn={servesUtsBrowserSignIn()}
        organizations={orgs.map(org => ({
          id: org.organizationId,
          name: org.organizationName,
        }))}
      />

      {!user.personal_account_disabled && (
        <Card id="delete-account" className="w-full rounded-xl border-destructive/40 shadow">
          <CardHeader>
            <CardTitle className="mb-2 flex items-center gap-2">
              <AlertTriangle className="size-5 text-destructive" />
              Danger Zone
            </CardTitle>
            <CardDescription>
              Account deletion is permanent and erases and anonymizes your personal account data
              across Kilo services.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-3">
              <p className="text-muted-foreground text-sm">
                Marketing emails and newsletters are unsubscribed automatically, and a negative
                credit balance does not block deletion. We will confirm completion by email, and you
                will be signed out after the deletion request starts. Cancel any active Kilo Pass or
                KiloClaw subscription before starting:{' '}
                <Link href="/subscriptions" className="underline underline-offset-4">
                  review and cancel your subscriptions
                </Link>
                .
              </p>
              <DeleteAccountDialog />
            </div>
          </CardContent>
        </Card>
      )}

      {process.env.NODE_ENV === 'development' && process.env.DEBUG_SHOW_DEV_UI && (
        <Card className="w-full rounded-xl border-red-800 bg-red-950/50 shadow lg:w-1/2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-red-200">
              <Wrench className="h-5 w-5" />
              Development Tools
            </CardTitle>
            <CardDescription className="text-red-300">
              These tools are only available in development mode.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <p className="text-muted-foreground text-sm font-medium">Add Credits</p>
                <DevAddCreditsButton />
              </div>
              <Separator />
              <div className="flex flex-col gap-2">
                <p className="text-muted-foreground text-sm font-medium">Consume Credits</p>
                <DevConsumeCreditsButton />
              </div>
              <Separator />
              <div className="flex flex-col gap-2">
                <CreateKilocodeOrgButton />
              </div>
              <Separator />
              <div className="flex flex-col gap-2">
                <p className="text-muted-foreground text-sm font-medium">Danger Zone</p>
                <DevNukeAccountButton kiloUserId={user.id} />
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </PageLayout>
  );
}
