import { Suspense } from 'react';
import { cookies, headers } from 'next/headers';
import AppSidebar from './components/AppSidebar';
import { AppTopbar } from './components/AppTopbar';
import { Sidebar, SidebarProvider, SidebarInset } from '@/components/ui/sidebar';
import { RoleTestingProvider } from '@/contexts/RoleTestingContext';
import { PageTitleProvider } from '@/contexts/PageTitleContext';
import { EventServiceProvider } from '@/contexts/EventServiceContext';
import { AdminOmnibox } from '@/components/admin-omnibox/AdminOmnibox';
import { AppShellSkipLink } from '@/components/AppShellSkipLink';
import { PrefetchedOrganizations } from './components/PrefetchedOrganizations';
import { PlatformPresenceMount } from './components/PlatformPresenceMount';
import { LegacySessionDatabasePurge } from '@/components/LegacySessionDatabasePurge';
import { WorktreeReviewDraftPurge } from '@/components/WorktreeReviewDraftPurge';
import { CustomerSourceSurvey } from '@/components/CustomerSourceSurvey';
import { MaintenanceBanner } from './components/MaintenanceBanner';
import { kfactoryEnabled } from '@/lib/kfactory/runtime';
import { parseSidebarStateCookie, SIDEBAR_COOKIE_NAME } from '@/components/ui/sidebar-cookie';
import { extractOrganizationIdFromPathname } from '@/lib/organizations/organization-pathname';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const defaultOpen = parseSidebarStateCookie((await cookies()).get(SIDEBAR_COOKIE_NAME)?.value);
  const pathname = (await headers()).get('x-pathname');
  const initialOrganizationId = extractOrganizationIdFromPathname(pathname);

  return (
    <RoleTestingProvider>
      <PageTitleProvider>
        <EventServiceProvider>
          <PlatformPresenceMount />
          <LegacySessionDatabasePurge />
          <WorktreeReviewDraftPurge />
          <SidebarProvider defaultOpen={defaultOpen}>
            <AppShellSkipLink />
            <div className="flex min-h-screen w-full">
              {/* An empty sidebar holds its width so the page does not shift when it streams in. */}
              <Suspense fallback={<Sidebar />}>
                <AppSidebar
                  kfactoryAvailable={kfactoryEnabled()}
                  initialOrganizationId={initialOrganizationId}
                />
              </Suspense>
              <SidebarInset>
                <AppTopbar initialOrganizationId={initialOrganizationId} />
                <MaintenanceBanner />
                <main id="main-content" tabIndex={-1} className="bg-background w-full flex-1">
                  {children}
                </main>
              </SidebarInset>
            </div>
          </SidebarProvider>
          <CustomerSourceSurvey />
          {/*
            The SSR-resolved user and organizations are streamed after the
            shell so a slow backend never delays the app shell or its route
            children. The hydration boundary updates the shared client query
            cache without wrapping or remounting the page.
          */}
          <Suspense fallback={null}>
            <PrefetchedOrganizations pathname={pathname} />
          </Suspense>
        </EventServiceProvider>
      </PageTitleProvider>
      <AdminOmnibox />
    </RoleTestingProvider>
  );
}
