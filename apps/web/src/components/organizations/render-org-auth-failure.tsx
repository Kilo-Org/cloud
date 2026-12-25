import type { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { AdminAccessDenied } from '@/app/admin/components/AdminAccessDenied';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { signInUrlWithCallbackPath } from '@kilocode/web-shared/lib/user/server';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { getLiveOrganizationName } from '@/lib/organizations/organization-name';
import { supportAccessNeededContent } from '@/lib/organizations/support-access-needed-content';
import { SupportAccessNeeded } from './SupportAccessNeeded';

type OrgAuthFailure = Extract<
  Awaited<ReturnType<typeof getAuthorizedOrgContext>>,
  { success: false }
>;

/**
 * Renders the canonical authorization-failure branches shared by organization
 * pages and layouts. Not a Server Action module, so it can be imported by
 * `'use server'` layout files without violating export restrictions.
 */
export async function renderOrgAuthFailure({
  organizationId,
  result,
  dashboardIsCurrent = false,
}: {
  organizationId: string;
  result: OrgAuthFailure;
  dashboardIsCurrent?: boolean;
}): Promise<JSX.Element> {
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
      dashboardIsCurrent,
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
