import { Suspense } from 'react';
import AppSidebar from './components/AppSidebar';
import { AppTopbar } from './components/AppTopbar';
import { Sidebar, SidebarProvider, SidebarInset } from '@/components/ui/sidebar';
import { RoleTestingProvider } from '@/contexts/RoleTestingContext';
import { PageTitleProvider } from '@/contexts/PageTitleContext';
import { EventServiceProvider } from '@/contexts/EventServiceContext';
import { kiloChatTokenIssuer } from '@/lib/kilo-chat/token';
import { AdminOmnibox } from '@/components/admin-omnibox';
import { AppShellSkipLink } from '@/components/AppShellSkipLink';
import { PrefetchedOrganizations } from './components/PrefetchedOrganizations';
import { PlatformPresenceMount } from './components/PlatformPresenceMount';
import { LegacySessionDatabasePurge } from '@/components/LegacySessionDatabasePurge';
import { CustomerSourceSurvey } from '@/components/CustomerSourceSurvey';
import { ChatGptReminderBanner } from '@/components/chatgpt/ChatGptReminderBanner';
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <RoleTestingProvider>
      <PageTitleProvider>
        <EventServiceProvider chatIssuer={kiloChatTokenIssuer()}>
          <PlatformPresenceMount />
          <LegacySessionDatabasePurge />
          {/*
            The SSR-resolved user is seeded here so every consumer that renders
            during hydration (the sidebar footer and the customer-source survey)
            agrees with the server markup. Both live inside this boundary.
          */}
          <PrefetchedOrganizations>
            <SidebarProvider>
              <AppShellSkipLink />
              <div className="flex min-h-screen w-full">
                {/* An empty sidebar holds its width so the page does not shift when it streams in. */}
                <Suspense fallback={<Sidebar />}>
                  <AppSidebar />
                </Suspense>
                <SidebarInset>
                  <AppTopbar />
                  <main id="main-content" tabIndex={-1} className="bg-background w-full flex-1">
                    <ChatGptReminderBanner />
                    {children}
                  </main>
                </SidebarInset>
              </div>
            </SidebarProvider>
            <CustomerSourceSurvey />
          </PrefetchedOrganizations>
        </EventServiceProvider>
      </PageTitleProvider>
      <AdminOmnibox />
    </RoleTestingProvider>
  );
}
