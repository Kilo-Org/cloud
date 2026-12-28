// Single source of truth for the routes linked from the sidebar footer user menu.
export const SIDEBAR_FOOTER_ROUTE_PATHS = {
  profile: '/profile',
  connectedAccounts: '/connected-accounts',
  sessions: '/account/sessions',
  dataExports: '/data-exports',
} as const;

export function getVisibleSidebarFooterRoutes(): readonly string[] {
  return Object.values(SIDEBAR_FOOTER_ROUTE_PATHS);
}

export function isSidebarFooterRoute(pathname: string): boolean {
  return getVisibleSidebarFooterRoutes().some(
    route => pathname === route || pathname.startsWith(`${route}/`)
  );
}
