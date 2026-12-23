import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { AdminAccessDenied } from '@/app/admin/components/AdminAccessDenied';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { signInUrlWithCallbackPath } from '@kilocode/web-shared/lib/user/server';
import { OrganizationContextProvider } from '@/components/organizations/OrganizationContext';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { rootRouter } from '@/routers/root-router';
import {
  buildOrganizationOnboardingChecklist,
  getOrganizationOnboardingStateForOrganization,
} from '@/lib/organizations/onboarding-checklist';
import { redirect } from 'next/navigation';

/** A slow backend must not hold the page; the client loads what the server did not. */
const WELCOME_PREFETCH_TIMEOUT_MS = 1500;

export default async function WelcomeLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const organizationId = decodeURIComponent(id);
  const result = await getAuthorizedOrgContext(organizationId, ORGANIZATION_BILLING_ROLES, {
    surface: 'server-component',
  });
  if (!result.success) {
    if (result.nextResponse.status === 401) redirect(await signInUrlWithCallbackPath());
    // A staff grant that needs a fresh proof renders the ceremony, not a redirect.
    if (result.stepUp) return <AdminStepUpGate requirement={result.stepUp} />;
    // Staff off the admin network get the admin refusal, not a generic redirect.
    if (result.adminNetworkDenial) {
      return (
        <AdminAccessDenied message={adminNetworkRefusalFor(result.adminNetworkDenial).message} />
      );
    }
    redirect('/profile');
  }
  const { user, organization } = result.data;

  // Seed the onboarding checklist from the organization row already loaded and
  // authorized above so the wizard paints immediately instead of issuing a
  // serial authenticated tRPC query after hydration. A failed or slow prefetch
  // is non-fatal: the client query still fetches and retries.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const prefetch = (async () => {
    try {
      const state = await getOrganizationOnboardingStateForOrganization(organization);
      if (timedOut) return;
      const checklist = buildOrganizationOnboardingChecklist(state);
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
      const organizationIds =
        organizationId === organization.id ? [organization.id] : [organization.id, organizationId];
      for (const id of organizationIds) {
        queryClient.setQueryData(
          trpc.organizations.getOnboardingChecklist.queryOptions({ organizationId: id }).queryKey,
          checklist
        );
      }
    } catch (error) {
      if (timedOut) return;
      Sentry.captureException(error);
    }
  })();
  try {
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, WELCOME_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <OrganizationContextProvider value={{ userRole: user.role, isKiloAdmin: user.is_admin }}>
        {children}
      </OrganizationContextProvider>
    </HydrationBoundary>
  );
}
