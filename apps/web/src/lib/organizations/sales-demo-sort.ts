// Shared default-selection ordering. Kept free of server-only imports so both
// server helpers (user/server.ts, organizations.ts) and client chrome
// (AppSidebar) can sort the same way. A sales demo org always wins; ties fall
// back to the previous created_at ASC, then id ASC order.

export type DefaultOrganizationSortable = {
  isSalesDemo?: boolean;
  created_at: string;
  organizationId: string;
};

export function isSalesDemoOrganizationSettings(
  settings: { is_sales_demo?: unknown } | null | undefined
): boolean {
  return settings?.is_sales_demo === true;
}

export function compareOrganizationsForDefault(
  a: DefaultOrganizationSortable,
  b: DefaultOrganizationSortable
): number {
  const aIsDemo = a.isSalesDemo === true;
  const bIsDemo = b.isSalesDemo === true;
  if (aIsDemo !== bIsDemo) {
    return aIsDemo ? -1 : 1;
  }

  if (a.created_at < b.created_at) {
    return -1;
  }
  if (a.created_at > b.created_at) {
    return 1;
  }

  if (a.organizationId < b.organizationId) {
    return -1;
  }
  if (a.organizationId > b.organizationId) {
    return 1;
  }
  return 0;
}
