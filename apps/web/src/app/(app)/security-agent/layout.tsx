import { SecurityAgentLayout } from '@/components/security-agent/SecurityAgentLayout';
import { SecurityAgentProvider } from '@/components/security-agent/SecurityAgentContext';
import { PrefetchedSecurityAgentProvider } from '@/components/security-agent/PrefetchedSecurityAgentProvider';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export const metadata = {
  title: 'Security Agent | Kilo Code',
  description: 'Monitor and manage security findings synced from Dependabot',
};

export default async function SecurityAgentRootLayout({ children }: { children: React.ReactNode }) {
  const { auth } = await getServerComponentUserOrRedirect();

  return (
    <PrefetchedSecurityAgentProvider resolvedAuth={auth}>
      <SecurityAgentProvider>
        <SecurityAgentLayout>{children}</SecurityAgentLayout>
      </SecurityAgentProvider>
    </PrefetchedSecurityAgentProvider>
  );
}
