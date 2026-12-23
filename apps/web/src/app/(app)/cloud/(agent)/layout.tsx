import { Suspense } from 'react';
import { CloudAgentProvider } from '@/components/cloud-agent-next/CloudAgentProvider';
import { CloudSidebar, CloudSidebarLayout } from '@/components/cloud-agent-next/CloudSidebarLayout';
import { PrefetchedCloudSidebar } from '@/components/cloud-agent-next/server/PrefetchedCloudSidebar';
import { readSidebarPreferences } from '@/components/cloud-agent-next/server/read-sidebar-preferences';
import { sidebarUpdatedSince } from '@/components/cloud-agent-next/hooks/sidebar-queries';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';

export default async function CloudAgentLayout({ children }: { children: React.ReactNode }) {
  const user = await getUserFromAuthOrRedirect();
  const updatedSince = sidebarUpdatedSince(new Date());
  const preferences = await readSidebarPreferences(user.id);

  return (
    <CloudAgentProvider key={user.id} userId={user.id}>
      <CloudSidebarLayout
        currentUserId={user.id}
        sidebarUpdatedSince={updatedSince}
        sidebarPreferences={preferences}
        sidebar={
          <PrefetchedCloudSidebar
            userId={user.id}
            organizationId={null}
            updatedSince={updatedSince}
            preferences={preferences}
          >
            <CloudSidebar
              currentUserId={user.id}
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
