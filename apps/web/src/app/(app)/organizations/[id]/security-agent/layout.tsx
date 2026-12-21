import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { SecurityAgentLayout } from '@/components/security-agent/SecurityAgentLayout';
import { SecurityAgentProvider } from '@/components/security-agent/SecurityAgentContext';

export const metadata = {
  title: 'Security Agent | Kilo Code',
  description: 'Monitor and manage security findings synced from Dependabot',
};

type LayoutProps = {
  params: Promise<{ id: string }>;
  children: React.ReactNode;
};

export default async function OrgSecurityAgentLayout({ params, children }: LayoutProps) {
  return (
    <OrganizationByPageLayout
      params={params}
      fullBleed
      render={({ organization, role }) => (
        <SecurityAgentProvider organizationId={organization.id} organizationRole={role}>
          <SecurityAgentLayout>{children}</SecurityAgentLayout>
        </SecurityAgentProvider>
      )}
    />
  );
}
