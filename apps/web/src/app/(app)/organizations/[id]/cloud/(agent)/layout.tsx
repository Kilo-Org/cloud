import { Suspense } from 'react';
import { CloudAgentProvider } from '@/components/cloud-agent-next/CloudAgentProvider';
import { CloudSidebarLayout } from '@/components/cloud-agent-next/CloudSidebarLayout';
import { PrefetchedCloudSidebar } from '@/components/cloud-agent-next/server/PrefetchedCloudSidebar';
import { readSidebarPreferences } from '@/components/cloud-agent-next/server/read-sidebar-preferences';
import { sidebarUpdatedSince } from '@/components/cloud-agent-next/hooks/sidebar-queries';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

export default async function OrgCloudAgentLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const [{ id }, { auth, user }] = await Promise.all([params, getServerComponentUserOrRedirect()]);
  const organizationId = decodeURIComponent(id);
  const updatedSince = sidebarUpdatedSince(new Date());
  const preferences = await readSidebarPreferences(user.id);

  return (
    <CloudAgentProvider
      key={`${user.id}:${organizationId}`}
      userId={user.id}
      organizationId={organizationId}
    >
      {/* Empty, not a loading message: the page streams in complete. */}
      <Suspense fallback={<div className="h-[calc(100dvh-3.5rem)] w-full" />}>
        <CloudSidebarLayout
          currentUserId={user.id}
          organizationId={organizationId}
          sidebarUpdatedSince={updatedSince}
          sidebarPreferences={preferences}
        >
          {children}
        </CloudSidebarLayout>
      </Suspense>
      {/* After the shell: hydrating first would fill the cache before the shell
          hydrates, mismatching its empty SSR markup. */}
      <Suspense fallback={null}>
        <PrefetchedCloudSidebar
          userId={user.id}
          organizationId={organizationId}
          updatedSince={updatedSince}
          preferences={preferences}
          resolvedAuth={auth}
        />
      </Suspense>
    </CloudAgentProvider>
  );
}
