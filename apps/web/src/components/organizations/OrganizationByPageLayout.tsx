'use server';
import {
  getAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport,
  type AuthorizedOrgData,
} from '@/lib/organizations/organization-auth';
import { AdminStepUpGate } from '@/lib/admin/require-admin-page';

import { AdminAccessDenied } from '@/app/admin/components/AdminAccessDenied';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { signInUrlWithCallbackPath } from '@kilocode/web-shared/lib/user/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { Organization } from '@kilocode/db/schema';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { rootRouter } from '@/routers/root-router';
import { getLiveOrganizationName } from '@/lib/organizations/organization-name';
import { getOrganizationTrialStatusForAuthorizedOrg } from '@/lib/organizations/organization-trial-status';
import { supportAccessNeededContent } from '@/lib/organizations/support-access-needed-content';
import { OrganizationTrialWrapper } from './OrganizationTrialWrapper';
import { SupportAccessBanner } from './SupportAccessBanner';
import { SupportAccessNeeded } from './SupportAccessNeeded';

/** A slow backend must not hold the page; the client loads what the server did not. */
const ORGANIZATION_TRIAL_PREFETCH_TIMEOUT_MS = 1500;

export async function OrganizationByPageLayout({
  params,
  render,
  fullBleed = false,
  roles,
  supportRead,
}: {
  params: Promise<{ id: string }>;
  render: ({
    role,
    organization,
    isGlobalAdmin,
    auth,
  }: {
    role: OrganizationRole;
    organization: Organization;
    isGlobalAdmin: boolean;
    isSupport: boolean;
    auth: AuthorizedOrgData;
  }) => JSX.Element;
  roles?: readonly OrganizationRole[];
  /** Exact support allowlist key. Pages that omit it require membership. */
  supportRead?: '/organizations/[id]' | '/organizations/[id]/usage-details';
  /** When true, skip the PageContainer wrapper. */
  fullBleed?: boolean;
}) {
  const { id } = await params;
  const organizationId = decodeURIComponent(id);
  const result = supportRead
    ? await getAuthorizedOrgContextOrSupport(organizationId, supportRead, roles, {
        surface: 'server-component',
      })
    : await getAuthorizedOrgContext(organizationId, roles, {
        surface: 'server-component',
      });
  if (!result.success) {
    if (result.nextResponse.status === 401) {
      redirect(await signInUrlWithCallbackPath());
    }
    // A staff grant that needs a fresh proof renders the ceremony, not a redirect.
    if (result.stepUp) {
      return <AdminStepUpGate requirement={result.stepUp} />;
    }
    // Staff off the admin network get the admin refusal, not a generic redirect.
    if (result.adminNetworkDenial) {
      return (
        <AdminAccessDenied message={adminNetworkRefusalFor(result.adminNetworkDenial).message} />
      );
    }
    const denial = result.denial;
    if (
      denial !== undefined &&
      denial.isPlatformAdmin &&
      (denial.status === 403 || denial.status === 503)
    ) {
      const organizationName = await getLiveOrganizationName(organizationId);
      const content = supportAccessNeededContent({
        organizationId,
        organizationName,
        reason: denial.reason,
        dashboardIsCurrent: supportRead === '/organizations/[id]',
      });
      return (
        <SupportAccessNeeded
          organizationId={organizationId}
          organizationName={organizationName}
          content={content}
        />
      );
    }
    redirect('/profile');
  }
  const { user, organization, access } = result.data;
  const isSupport = access.kind === 'support';
  // The authorization result already carries any guarded staff grant.
  const role = user.role;
  const content = (
    <>
      {access.kind === 'support' && <SupportAccessBanner access={access} />}
      {render({
        role,
        organization,
        isGlobalAdmin: user.is_admin && !isSupport,
        isSupport,
        auth: result.data,
      })}
    </>
  );
  // A read-only support report must not prompt staff to upgrade a customer's trial.
  if (isSupport && supportRead === '/organizations/[id]/usage-details') return content;

  // Seed the trial status from the organization row already loaded and
  // authorized above so consumers paint immediately instead of issuing a serial
  // authenticated query after hydration. A failed or slow read is non-fatal:
  // the client query still fetches and retries.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const prefetch = (async () => {
    try {
      const trialStatus = await getOrganizationTrialStatusForAuthorizedOrg({
        organization,
        access,
      });
      if (timedOut || !trialStatus) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
      const organizationIds =
        organizationId.toLowerCase() === organization.id.toLowerCase() &&
        organizationId !== organization.id
          ? [organization.id, organizationId]
          : [organization.id];
      for (const id of organizationIds) {
        queryClient.setQueryData(
          trpc.organizations.trialStatus.queryOptions({ organizationId: id }).queryKey,
          trialStatus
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
        }, ORGANIZATION_TRIAL_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <OrganizationTrialWrapper
        organizationId={organization.id}
        organizationName={organization.name}
        role={role}
        fullBleed={fullBleed}
      >
        {content}
      </OrganizationTrialWrapper>
    </HydrationBoundary>
  );
}
