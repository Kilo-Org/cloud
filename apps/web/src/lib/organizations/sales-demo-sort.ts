// Shared client-safe organization settings checks. Default organization
// ordering lives on the server in defaultOrganizationOrderBy; clients consume
// the order returned by organizations.list instead of re-sorting.

export function isSalesDemoOrganizationSettings(
  settings: { is_sales_demo?: unknown } | null | undefined
): boolean {
  return settings?.is_sales_demo === true;
}
