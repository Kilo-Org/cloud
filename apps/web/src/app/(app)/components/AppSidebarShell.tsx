'use client';

import { Sidebar, SidebarContent, SidebarHeader, SidebarRail } from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import HeaderLogo from '@/components/HeaderLogo';
import SidebarMenuList from './SidebarMenuList';
import SidebarUserFooter from './SidebarUserFooter';
import type { SidebarNavItem, SidebarMenuMode } from './sidebar-navigation';

type AppSidebarShellProps = Omit<React.ComponentProps<typeof Sidebar>, 'children'> & {
  organizationSwitcher: React.ReactNode;
  workspaceContextLabel?: string;
  sidebarMenu: SidebarMenuMode;
  backItems: SidebarNavItem[];
  kiloClawItems: SidebarNavItem[];
  dashboardItems: SidebarNavItem[];
  kiloClawEntryItems: SidebarNavItem[];
  cloudItems: SidebarNavItem[];
  accountItems: SidebarNavItem[];
  accountLoading?: boolean;
  allUrls: string[];
  user: React.ComponentProps<typeof SidebarUserFooter>['user'];
  isLoading: boolean;
  banner?: React.ReactNode;
};

export default function AppSidebarShell({
  organizationSwitcher,
  workspaceContextLabel,
  sidebarMenu,
  backItems,
  kiloClawItems,
  dashboardItems,
  kiloClawEntryItems,
  cloudItems,
  accountItems,
  accountLoading = false,
  allUrls,
  user,
  isLoading,
  banner = null,
  ...props
}: AppSidebarShellProps) {
  return (
    <Sidebar {...props}>
      <SidebarHeader className="p-4">
        <div className="flex flex-col gap-6">
          <div className="flex items-center gap-3">
            <HeaderLogo href="/profile" />
          </div>

          {organizationSwitcher ? (
            <div className="flex flex-col gap-1.5">
              {workspaceContextLabel && (
                <span className="type-eyebrow text-muted-foreground px-1">
                  {workspaceContextLabel}
                </span>
              )}
              {organizationSwitcher}
            </div>
          ) : (
            workspaceContextLabel && (
              <span className="type-eyebrow text-muted-foreground px-1">
                {workspaceContextLabel}
              </span>
            )
          )}
        </div>
      </SidebarHeader>

      <SidebarContent>
        {sidebarMenu === 'kiloClaw' ? (
          <>
            <SidebarMenuList label={null} items={backItems} />
            <SidebarMenuList label="KiloClaw" items={kiloClawItems} allUrls={allUrls} />
          </>
        ) : (
          <>
            <SidebarMenuList label="Dashboard" items={dashboardItems} allUrls={allUrls} />
            {kiloClawEntryItems.length > 0 && (
              <SidebarMenuList label={null} items={kiloClawEntryItems} allUrls={allUrls} />
            )}
            {cloudItems.length > 0 && (
              <SidebarMenuList label="Cloud" items={cloudItems} allUrls={allUrls} />
            )}
            {accountLoading ? (
              <div
                role="status"
                aria-label="Loading account navigation"
                className="flex flex-col gap-2 px-4 py-2"
              >
                <span className="type-eyebrow text-muted-foreground">Account</span>
                <Skeleton className="h-7 w-full" />
                <Skeleton className="h-7 w-4/5" />
                <Skeleton className="h-7 w-3/4" />
              </div>
            ) : (
              accountItems.length > 0 && (
                <SidebarMenuList label="Account" items={accountItems} allUrls={allUrls} />
              )
            )}
          </>
        )}
      </SidebarContent>

      {banner}
      <SidebarUserFooter user={user} isLoading={isLoading} />
      <SidebarRail />
    </Sidebar>
  );
}
