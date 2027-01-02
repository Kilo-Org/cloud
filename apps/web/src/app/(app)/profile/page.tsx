import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Wrench } from 'lucide-react';
import { Separator } from '@/components/ui/separator';
import ProfileCreditsCounter from '@/components/profile/ProfileCreditsCounter';
import ProfileExpiringCredits from '@/components/profile/ProfileExpiringCredits';
import { summarizeUserPayments } from '@kilocode/web-shared/lib/creditTransactions';
import { DevNukeAccountButton } from '@/components/dev/DevNukeAccountButton';
import { DevCreditsButton } from '@/components/dev/DevCreditsButton';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { getOAuthDisplayNames } from '@/lib/user';
import { isManagedAvatarUrl } from '@/lib/user/avatar';
import { getExtensionUrl } from '@/components/auth/getExtensionUrl';
import { cookies, headers } from 'next/headers';
import CreditPurchaseOptions from '@/components/payment/CreditPurchaseOptions';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';

import { AlertTriangle, Coins } from 'lucide-react';
import { SurveyCredits } from '@/components/SurveyCredits';
import { RedeemPromoCode } from '@/components/profile/RedeemPromoCode';
import { AutoTopUpToggle } from '@/components/payment/AutoTopUpToggle';
import { SupportCard } from '@/components/support/SupportCard';
import { getRequestUserOrganizationsWithSeats } from '@/lib/organizations/server-component-organizations';
import { PageLayout } from '@/components/PageLayout';
import { ProfileOrganizationsSection } from '@/components/profile/ProfileOrganizationsSection';
import { ProfileKiloPassSection } from '@/components/profile/ProfileKiloPassSection';
import { CreateKilocodeOrgButton } from '@/components/dev/CreateKilocodeOrgButton';
import { UserProfileCard } from '@/components/profile/UserProfileCard';
import { getContributorChampionProfileBadgeForUser } from '@/lib/contributor-champions/service';
import { CustomRoutersCard } from '@/components/auto-routing/CustomRoutersCard';
import { AutoRoutingModeCard } from '@/components/auto-routing/AutoRoutingModeCard';
import { smartAppBannerItunes } from '@/lib/smart-app-banner';
import { DeleteAccountDialog } from '@/components/profile/DeleteAccountDialog';
import { ResetAPITokenDialog } from '@/components/profile/ResetAPITokenDialog';
import { AccountCredentialsCard } from '@/components/auth/AccountCredentialsCard';
import { SignedInDevicesCard } from '@/components/auth/SignedInDevicesCard';
import {
  getCredentialCardReference,
  getSandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { rootRouter } from '@/routers/root-router';
import { prefetchSignedInDevices } from '@/lib/auth/signed-in-devices-prefetch';
import { prefetchAccountPats } from '@/lib/auth/account-pats-prefetch';
import { currentUsageReadScope, withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';

export const metadata = { itunes: smartAppBannerItunes('/profile') };

const KILO_PASS_PREFETCH_TIMEOUT_MS = 1500;
// Cap the optional usage recommendation below the prefetch timeout so a slow
// usage rollup cannot delay state hydration past the deadline.
const KILO_PASS_USAGE_PREFETCH_DEADLINE_MS = 1000;

function reportProfilePrefetchError(error: unknown) {
  if (
    error instanceof TRPCError &&
    (error.code === 'UNAUTHORIZED' ||
      error.code === 'FORBIDDEN' ||
      error.code === 'SERVICE_UNAVAILABLE' ||
      error.code === 'TIMEOUT')
  ) {
    return;
  }
  Sentry.captureException(error);
}

async function prefetchProfileQueries(
  queryClient: QueryClient,
  user: Awaited<ReturnType<typeof userOrRedirect>>
): Promise<boolean> {
  let usageUnavailable = false;
  try {
    const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
    const kiloPassState = queryClient
      .fetchQuery(trpc.kiloPass.getState.queryOptions())
      .then(async state => {
        const subscription = state.subscription;
        if (subscription != null && !isKiloPassSubscriptionEndedStatus(subscription.status)) {
          return;
        }
        if (currentUsageReadScope()?.remainingTimeoutMs() === 0) {
          usageUnavailable = true;
          return;
        }
        try {
          await queryClient.fetchQuery(
            trpc.kiloPass.getAverageMonthlyUsageLast3Months.queryOptions()
          );
        } catch (error) {
          reportProfilePrefetchError(error);
          usageUnavailable = true;
        }
      });
    const results = await Promise.allSettled([
      kiloPassState,
      queryClient.fetchQuery(trpc.user.getCreditSummary.queryOptions({})),
      queryClient.fetchQuery(trpc.user.getPaidCreditPolicy.queryOptions()),
      queryClient.fetchQuery(trpc.user.getAutoTopUpPaymentMethod.queryOptions()),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') reportProfilePrefetchError(result.reason);
    }
  } catch (error) {
    reportProfilePrefetchError(error);
  }
  return usageUnavailable;
}

export default async function ProfilePage({ searchParams }: AppPageProps) {
  // Read request-scoped cookies, headers and search params before any async I/O so the render
  // does not touch dynamic request APIs after the response shell has entered the after() phase.
  const [cookieStore, requestHeaders, params] = await Promise.all([
    cookies(),
    headers(),
    searchParams,
  ]);
  const { ideName, logoSrc } = getExtensionUrl(params, cookieStore);

  // One read answers the account, its redirect (bearer, retired cookie, blocked, absent or
  // unchecked session) and the credential card's session facts.
  const auth = await getUserFromSessionForCredentialIssuance({
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
  const user = await userOrRedirect(auth, '/users/sign_in', { requestHeaders });

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const devicesQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
  const kiloPassUsageDeadlineAt = Date.now() + KILO_PASS_USAGE_PREFETCH_DEADLINE_MS;
  const profilePrefetch = Promise.race([
    withUsageReadScope(() => prefetchProfileQueries(queryClient, user), {
      deadlineAt: kiloPassUsageDeadlineAt,
    }),
    new Promise<boolean>(resolve => {
      prefetchTimer = setTimeout(() => resolve(true), KILO_PASS_PREFETCH_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(prefetchTimer));
  const sessionRefPromise = getCredentialCardReference(user.id, auth);
  const devicesPrefetch = sessionRefPromise.then(sessionRef =>
    prefetchSignedInDevices(devicesQueryClient, {
      userId: user.id,
      auth,
      sessionRef,
      cookieHeader: requestHeaders.get('cookie'),
    })
  );
  const accountPatsPromise = sessionRefPromise.then(sessionRef =>
    prefetchAccountPats({
      userId: user.id,
      auth,
      sessionRef,
      cookieHeader: requestHeaders.get('cookie'),
    })
  );

  const [
    sandboxAccess,
    paymentsSummary,
    oauthDisplayNames,
    orgs,
    contributorChampionBadge,
    sessionRef,
    initialKeys,
    usageUnavailable,
  ] = await Promise.all([
    getSandboxCredentialAccess(user.id),
    summarizeUserPayments(user.id),
    getOAuthDisplayNames(user.id),
    getRequestUserOrganizationsWithSeats(user.id),
    getContributorChampionProfileBadgeForUser({ userId: user.id }),
    sessionRefPromise,
    accountPatsPromise,
    profilePrefetch,
    devicesPrefetch,
  ]);
  const githubOAuthDisplayName = oauthDisplayNames.get('github') ?? null;
  const hasPaid = paymentsSummary.payments_count > 0;
  const hasOrganizations = orgs.length > 0;

  const remainingCreditsText = hasOrganizations
    ? 'Remaining Personal Credits'
    : 'Remaining Credits';
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      {/* NOTE: When making changes to this structure, make sure to also update the structure in the loading.tsx file */}
      <PageLayout title="Profile">
        <div className="flex w-full flex-col gap-4 lg:flex-row">
          <Card className="flex-1 rounded-xl shadow-sm">
            <CardContent className="p-6">
              <UserProfileCard
                name={user.google_user_name}
                email={user.google_user_email}
                imageUrl={user.google_user_image_url}
                hasCustomAvatar={isManagedAvatarUrl(user.google_user_image_url)}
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

        <ProfileKiloPassSection usageUnavailable={usageUnavailable} />

        <ProfileOrganizationsSection orgs={orgs} />

        <div className="flex w-full flex-col gap-4 xl:flex-row xl:items-stretch">
          <div className="flex-3">
            <MessageErrorBoundary>
              <CreditPurchaseOptions
                isFirstPurchase={!hasPaid}
                showOrganizationWarning={hasOrganizations}
                purchaseActionVariant="secondary"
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
            ideName={ideName}
            logoSrc={logoSrc}
            isProminent={true}
            downloadActionVariant="secondary"
          />
        )}

        <SurveyCredits user={user} hasPaid={hasPaid} />

        <RedeemPromoCode />

        {!params.source && (
          <SupportCard
            ideName={ideName}
            logoSrc={logoSrc}
            isProminent={false}
            downloadActionVariant="secondary"
          />
        )}

        <AccountCredentialsCard
          key={sessionRef ?? 'sign-in'}
          sessionRef={sessionRef}
          canSignIn={servesUtsBrowserSignIn()}
          sandboxAccess={sandboxAccess}
          personalAccountDisabled={user.personal_account_disabled}
          footerAction={<ResetAPITokenDialog />}
          initialKeys={initialKeys?.keys}
          initialKeysFetchedAt={initialKeys?.fetchedAt}
        />

        <HydrationBoundary state={dehydrate(devicesQueryClient)}>
          <SignedInDevicesCard
            key={`devices-${sessionRef ?? 'sign-in'}`}
            sessionRef={sessionRef}
            canSignIn={servesUtsBrowserSignIn()}
            organizations={orgs.map(org => ({
              id: org.organizationId,
              name: org.organizationName,
            }))}
          />
        </HydrationBoundary>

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
                  credit balance does not block deletion. We will confirm completion by email, and
                  you will be signed out after the deletion request starts. Cancel any active Kilo
                  Pass or KiloClaw subscription before starting:{' '}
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
                  <DevCreditsButton mode="add" />
                </div>
                <Separator />
                <div className="flex flex-col gap-2">
                  <p className="text-muted-foreground text-sm font-medium">Consume Credits</p>
                  <DevCreditsButton mode="consume" />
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
    </HydrationBoundary>
  );
}
