const ORG_PATH_REGEX =
  /^\/organizations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

/**
 * Extract the organization UUID from a pathname, or return null when the path
 * is not an organization-scoped route. Pure helper shared by Server and Client
 * Components so both can resolve the organization context from a URL path
 * (the browser pathname or the server-stamped x-pathname header).
 */
export function extractOrganizationIdFromPathname(
  pathname: string | null | undefined
): string | null {
  if (!pathname) return null;
  const orgMatch = pathname.match(ORG_PATH_REGEX);
  return orgMatch ? orgMatch[1] : null;
}
