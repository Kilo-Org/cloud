import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { SecurityAgentLayout } from '@/components/security-agent/SecurityAgentLayout';
import { SecurityAgentProvider } from '@/components/security-agent/SecurityAgentContext';
import { PrefetchedSecurityAgentProvider } from '@/components/security-agent/PrefetchedSecurityAgentProvider';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export const metadata = {
  title: 'Security Agent | Kilo Code',
  description: 'Monitor and manage security findings synced from Dependabot',
};

type LayoutProps = {
  params: Promise<{ id: string }>;
  children: React.ReactNode;
};

export default async function OrgSecurityAgentLayout({ params, children }: LayoutProps) {
  const { auth } = await getServerComponentUserOrRedirect();

  return (
    <OrganizationByPageLayout
      params={params}
      fullBleed
      render={({ organization, role }) => (
        <PrefetchedSecurityAgentProvider organizationId={organization.id} resolvedAuth={auth}>
          <SecurityAgentProvider organizationId={organization.id} organizationRole={role}>
            <SecurityAgentLayout>{children}</SecurityAgentLayout>
          </SecurityAgentProvider>
        </PrefetchedSecurityAgentProvider>
      )}
    />
  );
}
