'use client';

import { Sidebar, SidebarContent, SidebarHeader, SidebarRail } from '@/components/ui/sidebar';
import HeaderLogo from '@/components/HeaderLogo';
import SidebarMenuList from './SidebarMenuList';
import SidebarUserFooter from './SidebarUserFooter';
import type { SidebarNavItem, SidebarMenuMode } from './sidebar-navigation';

type AppSidebarShellProps = Omit<React.ComponentProps<typeof Sidebar>, 'children'> & {
  organizationSwitcher: React.ReactNode;
  sidebarMenu: SidebarMenuMode;
  backItems: SidebarNavItem[];
  kiloClawItems: SidebarNavItem[];
  dashboardItems: SidebarNavItem[];
  kiloClawEntryItems: SidebarNavItem[];
  cloudItems: SidebarNavItem[];
  accountItems: SidebarNavItem[];
  allUrls: string[];
  user: React.ComponentProps<typeof SidebarUserFooter>['user'];
  isLoading: boolean;
  kfactoryAvailable?: boolean;
  banner?: React.ReactNode;
};

export default function AppSidebarShell({
  organizationSwitcher,
  sidebarMenu,
  backItems,
  kiloClawItems,
  dashboardItems,
  kiloClawEntryItems,
  cloudItems,
  accountItems,
  allUrls,
  user,
  isLoading,
  kfactoryAvailable = false,
  banner = null,
  ...props
}: AppSidebarShellProps) {
  return (
    <Sidebar {...props}>
      <SidebarHeader className="p-4">
        <div className="flex flex-col gap-8">
          <div className="flex items-center gap-3">
            <HeaderLogo href="/profile" />
          </div>

          {/* Organization Switcher */}
          {organizationSwitcher}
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
            {accountItems.length > 0 && (
              <SidebarMenuList label="Account" items={accountItems} allUrls={allUrls} />
            )}
          </>
        )}
      </SidebarContent>

      {banner}
      <SidebarUserFooter user={user} isLoading={isLoading} kfactoryAvailable={kfactoryAvailable} />
      <SidebarRail />
    </Sidebar>
  );
}
