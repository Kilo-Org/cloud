'use server';
import {
  getAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport,
} from '@/lib/organizations/organization-auth';
import { AdminStepUpGate } from '@/lib/admin/require-admin-page';

import { AdminAccessDenied } from '@/app/admin/components/AdminAccessDenied';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { signInUrlWithCallbackPath } from '@kilocode/web-shared/lib/user/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { Organization } from '@kilocode/db/schema';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { getLiveOrganizationName } from '@/lib/organizations/organization-name';
import { supportAccessNeededContent } from '@/lib/organizations/support-access-needed-content';
import { resolveOrganizationTrialStatus } from '@/lib/organizations/organization-trial-status';
import { captureException } from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { OrganizationTrialWrapper } from './OrganizationTrialWrapper';
import { SupportAccessBanner } from './SupportAccessBanner';
import { SupportAccessNeeded } from './SupportAccessNeeded';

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
  }: {
    role: OrganizationRole;
    organization: Organization;
    isGlobalAdmin: boolean;
    isSupport: boolean;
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
  const {
    user,
    organization,
    access,
    userBearerFamily,
    utsInteractiveSso,
    signedOrganizationId,
    organizationId: signedContextOrganizationId,
    utsPersonalScopeOnly,
    webSessionId,
    browserSessionFamily,
    ssoSourceOrganizationId,
    browserSessionSsoOrganization,
  } = result.data;
  const isSupport = access.kind === 'support';
  // The authorization result already carries any guarded staff grant.
  const role = user.role;
  const content = (
    <>
      {access.kind === 'support' && <SupportAccessBanner access={access} />}
      {render({ role, organization, isGlobalAdmin: user.is_admin && !isSupport, isSupport })}
    </>
  );
  // A read-only support report must not prompt staff to upgrade a customer's trial.
  if (isSupport && supportRead === '/organizations/[id]/usage-details') return content;

  const trialContext: TRPCContext = {
    user,
    ...(userBearerFamily === undefined ? {} : { userBearerFamily }),
    ...(utsInteractiveSso === undefined ? {} : { utsInteractiveSso }),
    ...(signedOrganizationId === undefined ? {} : { signedOrganizationId }),
    ...(signedContextOrganizationId === undefined
      ? {}
      : { organizationId: signedContextOrganizationId }),
    ...(utsPersonalScopeOnly === true ? { utsPersonalScopeOnly: true } : {}),
    ...(webSessionId !== undefined &&
      browserSessionFamily !== 'uts' && {
        browserSso: {
          ...(ssoSourceOrganizationId === undefined
            ? {}
            : { ssoOrganizationId: ssoSourceOrganizationId }),
          ...(browserSessionSsoOrganization === undefined
            ? {}
            : { workosOrganizationId: browserSessionSsoOrganization }),
        },
      }),
  };

  const queryClient = new QueryClient();
  try {
    const trialStatus = await resolveOrganizationTrialStatus({
      organization,
      organizationAccess: access,
      includeCheckoutTarget: true,
      ctx: trialContext,
    });
    const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: trialContext, queryClient });
    queryClient.setQueryData(
      trpc.organizations.trialStatus.queryKey({ organizationId: organization.id }),
      trialStatus
    );
  } catch (error) {
    // Trial prefetch failures are non-fatal; the client query can still recover.
    captureException(error);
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
