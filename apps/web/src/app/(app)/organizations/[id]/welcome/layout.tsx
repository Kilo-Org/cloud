import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { renderOrgAuthFailure } from '@/components/organizations/render-org-auth-failure';
import { OrganizationAdminContextProvider } from '@/components/organizations/OrganizationContextWrapper';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';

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
    return renderOrgAuthFailure({ organizationId, result });
  }
  const { user } = result.data;

  return (
    <OrganizationAdminContextProvider role={user.role}>{children}</OrganizationAdminContextProvider>
  );
}
