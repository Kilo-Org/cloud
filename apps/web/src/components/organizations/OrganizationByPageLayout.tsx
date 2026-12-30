'use server';
import {
  getAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport,
  type AuthorizedOrgData,
} from '@/lib/organizations/organization-auth';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { Organization } from '@kilocode/db/schema';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import * as Sentry from '@sentry/nextjs';
import { Suspense, type JSX } from 'react';
import {
  ORGANIZATION_TRIAL_STATUS_SSR_TIMEOUT_MS,
  organizationTrialStatusQueryKey,
  resolveOrganizationTrialStatus,
} from '@/lib/organizations/organization-trial-status';
import { startTrialStatusPrefetch } from '@/lib/organizations/organization-trial-prefetch';
import { OrganizationTrialWrapper } from './OrganizationTrialWrapper';
import {
  OrganizationTrialStatusHydratedSignal,
  OrganizationTrialStatusHydrationProvider,
} from './organization-trial-status-hydration';
import { SupportAccessBanner } from './SupportAccessBanner';
import { renderOrgAuthFailure } from './render-org-auth-failure';

function isExpectedTrialStatusPrefetchError(error: unknown): boolean {
  return (
    error instanceof TRPCError &&
    (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED')
  );
}

async function OrganizationTrialStatusHydration({
  queryClient,
  ready,
}: {
  queryClient: QueryClient;
  ready: Promise<void>;
}) {
  await ready;
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <OrganizationTrialStatusHydratedSignal />
    </HydrationBoundary>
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
    return renderOrgAuthFailure({
      organizationId,
      result,
      dashboardIsCurrent: supportRead === '/organizations/[id]',
    });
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
  const prefetch = startTrialStatusPrefetch({
    timeoutMs: ORGANIZATION_TRIAL_STATUS_SSR_TIMEOUT_MS,
    run: async signal => {
      try {
        const trialStatus = await resolveOrganizationTrialStatus({
          organization,
          organizationId,
          access,
          requestAuth: auth,
          signal,
        });
        if (signal.aborted) return;
        queryClient.setQueryData(organizationTrialStatusQueryKey(organization.id), trialStatus);
        if (organizationId !== organization.id) {
          queryClient.setQueryData(organizationTrialStatusQueryKey(organizationId), trialStatus);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (!isExpectedTrialStatusPrefetchError(error)) Sentry.captureException(error);
      }
    },
  });

  return (
    <OrganizationTrialStatusHydrationProvider>
      <OrganizationTrialWrapper
        organizationId={organization.id}
        organizationName={organization.name}
        role={role}
        fullBleed={fullBleed}
      >
        {content}
      </OrganizationTrialWrapper>
      <Suspense fallback={null}>
        <OrganizationTrialStatusHydration queryClient={queryClient} ready={prefetch.ready} />
      </Suspense>
    </OrganizationTrialStatusHydrationProvider>
  );
}
