import React from 'react';
import { cookies } from 'next/headers';
import { getAdminServerComponentAuth } from '@/lib/admin/require-admin-page';
import UnauthorizedPage from './unauthorized/page';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { AppSidebar } from './components/AppSidebar';
import { Toaster } from '@/components/ui/sonner';
import { BuildInfo } from '@/app/admin/components/BuildInfo';
import { AppShellSkipLink } from '@/components/AppShellSkipLink';

import { AdminStepUpInterstitial } from '@/components/admin/step-up/AdminStepUpInterstitial';
import { AdminAccessDenied } from '@/app/admin/components/AdminAccessDenied';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { parseSidebarStateCookie, SIDEBAR_COOKIE_NAME } from '@/components/ui/sidebar-cookie';

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // The same staff admission as every admin request: current role, network,
  // browser session and a live session proof when step-up is on.
  const auth = await getAdminServerComponentAuth();

  if (!auth.user) {
    if (auth.adminNetworkDenial) {
      return (
        <AdminAccessDenied message={adminNetworkRefusalFor(auth.adminNetworkDenial).message} />
      );
    }
    // One verification surface only: when the session needs step-up, render the
    // interstitial without the sidebar so no admin query opens a second dialog.
    if (auth.stepUp) {
      return (
        <main id="main-content" tabIndex={-1}>
          <AdminStepUpInterstitial
            requirement={{ code: auth.stepUp.code }}
            variant="page"
            expectedUserId={auth.stepUpUserId}
          />
        </main>
      );
    }
    return <UnauthorizedPage />;
  }

  const defaultOpen = parseSidebarStateCookie((await cookies()).get(SIDEBAR_COOKIE_NAME)?.value);

  return (
    <div className="flex min-h-screen">
      <SidebarProvider defaultOpen={defaultOpen}>
        <AppShellSkipLink />
        <AppSidebar variant="inset">
          {/* Need to pass BuildInfo as children from a server component to make it have access to the right variables */}
          <BuildInfo />
        </AppSidebar>
        <SidebarInset>
          <main id="main-content" tabIndex={-1} className="flex min-h-0 flex-1 flex-col">
            {children}
          </main>
        </SidebarInset>
      </SidebarProvider>
      <Toaster />
    </div>
  );
}
