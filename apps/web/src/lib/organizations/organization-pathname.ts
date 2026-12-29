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

/**
 * Resolve the organization context for the app shell. During a notFound()
 * boundary render usePathname() can report null or /_not-found instead of the
 * requested path, so fall back to the current browser location when available.
 * The browser location takes precedence over the layout's initialOrganizationId
 * because shared layouts preserve that prop across client-side navigations.
 */
export function resolveOrganizationIdFromPath({
  urlOrganizationId,
  pathname,
  initialOrganizationId,
  browserPathname,
}: {
  urlOrganizationId: string | null | undefined;
  pathname: string | null | undefined;
  initialOrganizationId: string | null | undefined;
  browserPathname: string | null | undefined;
}): string | null {
  if (urlOrganizationId) return urlOrganizationId;
  if (!pathname || pathname === '/_not-found') {
    if (browserPathname !== undefined) {
      return extractOrganizationIdFromPathname(browserPathname);
    }
    return initialOrganizationId ?? null;
  }
  return null;
}
