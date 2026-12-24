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
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { Organization } from '@kilocode/db/schema';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import * as Sentry from '@sentry/nextjs';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { getLiveOrganizationName } from '@/lib/organizations/organization-name';
import { supportAccessNeededContent } from '@/lib/organizations/support-access-needed-content';
import {
  ORGANIZATION_TRIAL_STATUS_SSR_TIMEOUT_MS,
  organizationTrialStatusQueryKey,
  resolveOrganizationTrialStatus,
} from '@/lib/organizations/organization-trial-status';
import { OrganizationTrialWrapper } from './OrganizationTrialWrapper';
import { SupportAccessBanner } from './SupportAccessBanner';
import { SupportAccessNeeded } from './SupportAccessNeeded';

function isExpectedTrialStatusPrefetchError(error: unknown): boolean {
  return (
    error instanceof TRPCError &&
    (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED')
  );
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
  const [{ id }, auth] = await Promise.all([params, getServerComponentAuth()]);
  const organizationId = decodeURIComponent(id);
  const result = supportRead
    ? await getAuthorizedOrgContextOrSupport(organizationId, supportRead, roles, {
        surface: 'server-component',
        resolvedAuth: auth,
      })
    : await getAuthorizedOrgContext(organizationId, roles, {
        surface: 'server-component',
        resolvedAuth: auth,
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

  const queryClient = new QueryClient({
    // Never retry a failing prefetch on the server; the client-side query retries after hydration.
    defaultOptions: { queries: { retry: false } },
  });
  const trialStatusAbort = new AbortController();
  const prefetch = (async () => {
    try {
      const trialStatus = await resolveOrganizationTrialStatus({
        organization,
        organizationId,
        access,
        requestAuth: auth,
        signal: trialStatusAbort.signal,
      });
      if (trialStatusAbort.signal.aborted) return;
      queryClient.setQueryData(organizationTrialStatusQueryKey(organization.id), trialStatus);
      if (organizationId !== organization.id) {
        queryClient.setQueryData(organizationTrialStatusQueryKey(organizationId), trialStatus);
      }
    } catch (error) {
      if (trialStatusAbort.signal.aborted) return;
      if (!isExpectedTrialStatusPrefetchError(error)) Sentry.captureException(error);
    }
  })();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        deadlineTimer = setTimeout(() => {
          trialStatusAbort.abort();
          resolve();
        }, ORGANIZATION_TRIAL_STATUS_SSR_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(deadlineTimer);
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
