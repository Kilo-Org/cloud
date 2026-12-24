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
import { getLiveOrganizationName } from '@/lib/organizations/organization-name';
import { supportAccessNeededContent } from '@/lib/organizations/support-access-needed-content';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import * as Sentry from '@sentry/nextjs';
import { rootRouter } from '@/routers/root-router';
import {
  getOrganizationTrialStatus,
  type OrganizationTrialStatusContext,
} from '@/lib/organizations/organization-trial-status';
import { OrganizationTrialWrapper } from './OrganizationTrialWrapper';
import { SupportAccessBanner } from './SupportAccessBanner';
import { SupportAccessNeeded } from './SupportAccessNeeded';

const TRIAL_STATUS_PREFETCH_TIMEOUT_MS = 1500;

function trialStatusContext(auth: AuthorizedOrgData): OrganizationTrialStatusContext {
  const hasBrowserSession =
    auth.webSessionId !== undefined ||
    auth.browserSessionFamily === 'uts' ||
    auth.ssoSourceOrganizationId !== undefined ||
    auth.browserSessionSsoOrganization !== undefined;
  const browserSso =
    hasBrowserSession && auth.userBearerFamily !== 'uts'
      ? {
          ...(auth.ssoSourceOrganizationId === undefined
            ? {}
            : { ssoOrganizationId: auth.ssoSourceOrganizationId }),
          ...(auth.browserSessionSsoOrganization === undefined
            ? {}
            : { workosOrganizationId: auth.browserSessionSsoOrganization }),
        }
      : undefined;
  return {
    user: auth.user,
    ...(auth.userBearerFamily === 'uts' ? { userBearerFamily: 'uts' as const } : {}),
    ...(auth.utsInteractiveSso === undefined ? {} : { utsInteractiveSso: auth.utsInteractiveSso }),
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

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

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const trialStatus = await getOrganizationTrialStatus({
        organizationId,
        organization,
        access,
        includeCheckoutTarget: true,
        context: trialStatusContext(result.data),
      });
      if (timedOut) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx: { user }, queryClient });
      queryClient.setQueryData(
        trpc.organizations.trialStatus.queryOptions({ organizationId: organization.id }).queryKey,
        trialStatus
      );
      if (organizationId !== organization.id) {
        queryClient.setQueryData(
          trpc.organizations.trialStatus.queryOptions({ organizationId }).queryKey,
          trialStatus
        );
      }
    })();
    void prefetch.catch(error => {
      if (timedOut) Sentry.captureException(error);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, TRIAL_STATUS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) await queryClient.cancelQueries();
  } catch (error) {
    Sentry.captureException(error);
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
