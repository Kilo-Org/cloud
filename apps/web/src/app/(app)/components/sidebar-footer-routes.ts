// Single source of truth for the routes linked from the sidebar footer user menu.
export const SIDEBAR_FOOTER_ROUTE_PATHS = {
  profile: '/profile',
  connectedAccounts: '/connected-accounts',
  sessions: '/account/sessions',
  kfactory: '/kfactory',
  dataExports: '/data-exports',
} as const;

// `kfactoryVisible` is the resolved per-account visibility (global availability plus the
// account's KFactory access result), not the global availability flag alone.
export function getVisibleSidebarFooterRoutes(kfactoryVisible: boolean): readonly string[] {
  return Object.entries(SIDEBAR_FOOTER_ROUTE_PATHS)
    .filter(([key]) => key !== 'kfactory' || kfactoryVisible)
    .map(([, path]) => path);
}

export function isSidebarFooterRoute(pathname: string, kfactoryVisible = false): boolean {
  return getVisibleSidebarFooterRoutes(kfactoryVisible).some(
    route => pathname === route || pathname.startsWith(`${route}/`)
  );
}
