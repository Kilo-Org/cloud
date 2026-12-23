import { Suspense } from 'react';
import { CloudAgentProvider } from '@/components/cloud-agent-next/CloudAgentProvider';
import { CloudSidebar, CloudSidebarLayout } from '@/components/cloud-agent-next/CloudSidebarLayout';
import { PrefetchedCloudSidebar } from '@/components/cloud-agent-next/server/PrefetchedCloudSidebar';
import { readSidebarPreferences } from '@/components/cloud-agent-next/server/read-sidebar-preferences';
import { sidebarUpdatedSince } from '@/components/cloud-agent-next/hooks/sidebar-queries';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';

export default async function OrgCloudAgentLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const [{ id }, user] = await Promise.all([params, getUserFromAuthOrRedirect()]);
  const organizationId = decodeURIComponent(id);
  const updatedSince = sidebarUpdatedSince(new Date());
  const preferences = await readSidebarPreferences(user.id);

  return (
    <CloudAgentProvider
      key={`${user.id}:${organizationId}`}
      userId={user.id}
      organizationId={organizationId}
    >
      <CloudSidebarLayout
        currentUserId={user.id}
        organizationId={organizationId}
        sidebarUpdatedSince={updatedSince}
        sidebarPreferences={preferences}
        sidebar={
          <PrefetchedCloudSidebar
            userId={user.id}
            organizationId={organizationId}
            updatedSince={updatedSince}
            preferences={preferences}
          >
            <CloudSidebar
              currentUserId={user.id}
              organizationId={organizationId}
              sidebarUpdatedSince={updatedSince}
              sidebarPreferences={preferences}
            />
          </PrefetchedCloudSidebar>
        }
      >
        <Suspense fallback={<div className="h-full w-full" />}>{children}</Suspense>
      </CloudSidebarLayout>
    </CloudAgentProvider>
  );
}
