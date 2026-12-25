// Single source of truth for the routes linked from the sidebar footer user menu.
export const SIDEBAR_FOOTER_ROUTE_PATHS = {
  profile: '/profile',
  connectedAccounts: '/connected-accounts',
  sessions: '/account/sessions',
  kfactory: '/kfactory',
  dataExports: '/data-exports',
} as const;

export function getVisibleSidebarFooterRoutes(kfactoryAvailable: boolean): readonly string[] {
  return Object.entries(SIDEBAR_FOOTER_ROUTE_PATHS)
    .filter(([key]) => key !== 'kfactory' || kfactoryAvailable)
    .map(([, path]) => path);
}

export function isSidebarFooterRoute(pathname: string, kfactoryAvailable = false): boolean {
  return getVisibleSidebarFooterRoutes(kfactoryAvailable).some(
    route => pathname === route || pathname.startsWith(`${route}/`)
  );
}
