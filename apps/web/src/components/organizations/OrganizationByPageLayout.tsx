'use server';
import {
  getAuthorizedOrgContext,
  getAuthorizedOrgContextOrSupport,
} from '@/lib/organizations/organization-auth';
import { AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { isSupportAccessEnabled } from '@kilocode/web-shared/lib/admin/support-access';
import { AdminAccessDenied } from '@/app/admin/components/AdminAccessDenied';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { signInUrlWithCallbackPath } from '@kilocode/web-shared/lib/user/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { Organization } from '@kilocode/db/schema';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { getLiveOrganizationName } from '@/lib/organizations/organization-name';
import { supportAccessNeededContent } from '@/lib/organizations/support-access-needed-content';
import { OrganizationTrialWrapper } from './OrganizationTrialWrapper';
import { SupportAccessBanner } from './SupportAccessBanner';
import { SupportAccessNeeded } from './SupportAccessNeeded';
import { canManageOrganization } from '@kilocode/app-shared/organizations';

export async function OrganizationByPageLayout({
  params,
  render,
  fullBleed = false,
  roles,
  supportRead = false,
  allowLocalSessionSyncRestriction = false,
}: {
  params: Promise<{ id: string }>;
  render: ({
    role,
    organization,
    isGlobalAdmin,
    isMember,
  }: {
    role: OrganizationRole;
    organization: Organization;
    isGlobalAdmin: boolean;
    isMember: boolean;
  }) => JSX.Element;
  roles?: readonly OrganizationRole[];
  /**
   * The organization dashboard is an allowlisted support read surface; other
   * pages require membership.
   */
  supportRead?: boolean;
  allowLocalSessionSyncRestriction?: boolean;
  /** When true, skip the PageContainer wrapper. */
  fullBleed?: boolean;
}) {
  const { id } = await params;
  const organizationId = decodeURIComponent(id);
  const result = supportRead
    ? await getAuthorizedOrgContextOrSupport(organizationId, '/organizations/[id]', roles, {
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
      isSupportAccessEnabled() &&
      (denial.status === 403 || denial.status === 503)
    ) {
      const organizationName = await getLiveOrganizationName(organizationId);
      const content = supportAccessNeededContent({
        organizationId,
        organizationName,
        reason: denial.reason,
        dashboardIsCurrent: supportRead,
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
  const isMember = access.kind === 'member';
  return (
    <OrganizationTrialWrapper
      organizationId={organization.id}
      role={role}
      fullBleed={fullBleed}
      allowLocalSessionSyncRestriction={
        allowLocalSessionSyncRestriction && isMember && canManageOrganization(role)
      }
    >
      {access.kind === 'support' && <SupportAccessBanner access={access} />}
      {render({ role, organization, isGlobalAdmin: user.is_admin && !isSupport, isMember })}
    </OrganizationTrialWrapper>
  );
}
